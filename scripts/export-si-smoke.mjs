/**
 * 社保导出接线烟雾测试（M2：S3 的导出级断言）
 *
 * 背景：align-test.mjs 只测了对齐 helper 和匹配逻辑，没碰 exportExcel。
 * 把社保分支的 matchSourceRow: true 删掉、或把写回改回按序号写，9/9 照样全绿。
 * 这个脚本跑一次真导出，断言“导出 = 模板行号直配”，删 flag / 改回序号写法都会失败。
 *
 * 做法：拿真实模板的副本，在社保表中间抠掉一个名字格（第 30 行）造一个“空行”，
 * 再对着真实库的副本跑一次 exportExcel，断言：
 *   E1 空行以下的人没往上提一位（各回各行）——锁 S1 与接线
 *   E2 被抠掉的那行是空的
 *   E3 被抠掉的那个人追加到最后一行之后（行号直配的兜底）
 *   E4 追加行之后再无数据
 *   E5 导出的人数 = 模板人数
 *   E6 导出报告写了“追加 1 条”（锁 S4 的追加计数）
 *   E7–E9 数据库分支同理（锁 M-3 的空行计数）：把数据库表第 100 行的姓名改成一个
 *   库里没有的名字“测试甲”，导出后那行应为空、那个人追加到表后、报告写“1 行未匹配
 *   到记录；另有 1 条追加到表后”
 *
 * 用法：
 *   npm run test:export-si
 *   npx tsx scripts/export-si-smoke.mjs --template ./途虎HR人员登记.xlsx --db ./data/hr.db
 * 库的默认找法（按顺序取第一个存在的）：--db 参数 → DATABASE_URL → ./data/hr.db
 * （仓库正路，.env.example）→ ./prisma/data/hr.db（盒子上的实际位置）。
 * 模板默认取仓库根目录的 途虎HR人员登记.xlsx。
 *
 * 注意：E1 是“导出 = 当前模板”的快照断言——库里有人合法改名（S2/M1 要保的那种）
 * 时 E1 会红，那时先确认改名，再把模板同步更新，不是测试错了。
 *
 * 只读：模板与库都只读副本（临时目录），不写生产数据、不写原文件。
 * 运行：纯本地/盒上，不连网。导出本身约 20 秒（要压平 6 万个公式格）。
 */
import assert from "node:assert";
import ExcelJS from "exceljs";
import JSZip from "jszip";
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SHEET = "社保总名单";
const GAP_ROW = 30; // 在模板中间抠掉的姓名行（须在原模板里有名字）
const DB_SHEET = "数据库";
const DB_RENAME_ROW = 100; // 数据库表里改名的行（须在原模板里有名字）
const DB_FAKE_NAME = "测试甲"; // 库里没有的名字，改名后该行配不上记录
const DB_FAKE_ID = "110000200001010001"; // 库里没有的身份证号（改名必须连身份证一起改，见 ②b）
// 社保姓名列 = LAYOUT["社保总名单"].nameCol（= 3）；导出服务在步骤③才 import，
// 这里先用常量，步骤③会断言它与 LAYOUT 一致，改 LAYOUT 时这里会立刻报错提醒。
const NAME_COL = 3;

let pass = 0;
let fail = 0;
const failures = [];
function check(id, title, fn) {
  try {
    fn();
    pass++;
    console.log(`  ✓ ${id} ${title}`);
  } catch (e) {
    fail++;
    failures.push(`${id} ${title} —— ${e.message}`);
    console.log(`  ✗ ${id} ${title} —— ${e.message}`);
  }
}

function arg(name, def) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : def;
}

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const templatePath = resolve(arg("--template", join(repoRoot, "途虎HR人员登记.xlsx")));
// 2026-12-02 修 M-1：默认库路径原来写 ./prisma/data/hr.db，仓库正路其实是 ./data/hr.db
// （.env.example）；盒子上的库在 prisma/data 下只是部署时的实际位置。按顺序取第一个存在的。
function resolveDbPath() {
  const fromArg = arg("--db");
  if (fromArg) return resolve(fromArg);
  const envUrl = process.env.DATABASE_URL;
  if (envUrl) return resolve(repoRoot, envUrl.replace(/^file:/, ""));
  for (const cand of ["data/hr.db", "prisma/data/hr.db"]) {
    const p = join(repoRoot, cand);
    if (existsSync(p)) return p;
  }
  return join(repoRoot, "data/hr.db"); // 都没有时，报错里给正路
}
const dbPath = resolveDbPath();
if (!existsSync(templatePath)) {
  console.error(`模板不存在：${templatePath}（用 --template 指定）`);
  process.exit(1);
}
if (!existsSync(dbPath)) {
  console.error(`库不存在：${dbPath}（用 --db 指定，或设 DATABASE_URL；正路是 ./data/hr.db）`);
  process.exit(1);
}

const tmp = mkdtempSync(join(tmpdir(), "si-smoke-"));
try {
  // ---------- ① 读原模板的社保姓名（行号 → 姓名） ----------
  const origWb = new ExcelJS.Workbook();
  await origWb.xlsx.readFile(templatePath);
  const origWs = origWb.getWorksheet(SHEET);
  if (!origWs) throw new Error(`模板里没有「${SHEET}」`);
  const origNames = new Map();
  for (let r = 2; r <= origWs.rowCount; r++) {
    const v = origWs.getRow(r).getCell(NAME_COL).value;
    if (v !== null && v !== undefined && String(v).trim() !== "") {
      origNames.set(r, String(v).trim());
    }
  }
  if (origNames.size === 0) throw new Error("原模板社保表读不到姓名");
  if (!origNames.has(GAP_ROW)) throw new Error(`原模板第 ${GAP_ROW} 行没有姓名，换个 GAP_ROW`);
  const lastNameRow = Math.max(...origNames.keys());
  const gapName = origNames.get(GAP_ROW);
  console.log(`原模板社保 ${origNames.size} 人（行 ${Math.min(...origNames.keys())}–${lastNameRow}），抠掉第 ${GAP_ROW} 行「${gapName}」造空行`);

  // ---------- ①b 读原模板的数据库姓名（行号 → 姓名），为 E7–E9 准备 ----------
  const origDbWs = origWb.getWorksheet(DB_SHEET);
  if (!origDbWs) throw new Error(`模板里没有「${DB_SHEET}」`);
  const origDbNames = new Map();
  for (let r = 3; r <= origDbWs.rowCount; r++) {
    const v = origDbWs.getRow(r).getCell(5).value; // 数据库姓名列 = 5（LAYOUT["数据库"].nameCol）
    if (v !== null && v !== undefined && String(v).trim() !== "") {
      origDbNames.set(r, String(v).trim());
    }
  }
  if (origDbNames.size === 0) throw new Error("原模板数据库表读不到姓名");
  if (!origDbNames.has(DB_RENAME_ROW)) throw new Error(`原模板数据库第 ${DB_RENAME_ROW} 行没有姓名，换个 DB_RENAME_ROW`);
  if ([...origDbNames.values()].includes(DB_FAKE_NAME)) {
    throw new Error(`「${DB_FAKE_NAME}」已在模板里，换个假名`);
  }
  const lastDbRow = Math.max(...origDbNames.keys());
  const dbRenamedName = origDbNames.get(DB_RENAME_ROW);
  console.log(`原模板数据库 ${origDbNames.size} 人（行 3–${lastDbRow}），把第 ${DB_RENAME_ROW} 行「${dbRenamedName}」改成「${DB_FAKE_NAME}」`);

  // ---------- ② 模板副本：用 JSZip 只改两个格子，其他字节原样 ----------
  const tmpTemplate = join(tmp, "途虎HR人员登记.xlsx");
  copyFileSync(templatePath, tmpTemplate);
  const zip = await JSZip.loadAsync(readFileSync(tmpTemplate));
  // 按表名取 sheet 的 XML 路径（workbook.xml + rels）
  async function sheetXmlPath(sheetName) {
    const wbXml = await zip.file("xl/workbook.xml").async("string");
    const rid = wbXml.match(new RegExp(`<sheet name="${sheetName}"[^>]*r:id="(rId\\d+)"`))?.[1];
    if (!rid) throw new Error(`workbook.xml 里找不到「${sheetName}」`);
    const relsXml = await zip.file("xl/_rels/workbook.xml.rels").async("string");
    const target = relsXml.match(new RegExp(`Id="${rid}"[^>]*Target="([^"]+)"`))?.[1];
    if (!target) throw new Error(`rels 里找不到 ${rid} 的 Target`);
    const clean = target.replace(/^\/+/, "").replace(/^\.\.\//, "");
    return clean.startsWith("xl/") ? clean : `xl/${clean}`;
  }
  // ②a 社保：删 C30 格子，造一个空行
  const siPath = await sheetXmlPath(SHEET);
  const siXml = await zip.file(siPath).async("string");
  const cellRe = new RegExp(`<c r="${String.fromCharCode(64 + NAME_COL)}${GAP_ROW}"[^>]*(?:/>|>[\\s\\S]*?</c>)`);
  if (!cellRe.test(siXml)) throw new Error(`社保表里找不到 ${String.fromCharCode(64 + NAME_COL)}${GAP_ROW} 格子`);
  zip.file(siPath, siXml.replace(cellRe, ""));
  // ②b 数据库：把 E100 的姓名改成“测试甲”、F100 的身份证改成一个假号
  // （两个都要改：只改名，② 身份证唯一仍会取到那条记录；只改身份证，⓪a/①
  // 按姓名仍会取到。姓名+身份证都对不上，①②③ 全落空，④ 从不按姓名猜，
  // 该行才留空、那个人才追加到表后——这正是 M-3 要锁的“空行计数”。）
  const dbPathXml = await sheetXmlPath(DB_SHEET);
  const dbXml = await zip.file(dbPathXml).async("string");
  const dbNameRe = new RegExp(`<c r="E${DB_RENAME_ROW}"([^>]*)><v>(\\d+)</v></c>`);
  const dbIdRe = new RegExp(`<c r="F${DB_RENAME_ROW}"([^>]*)><v>(\\d+)</v></c>`);
  if (!dbNameRe.test(dbXml)) throw new Error(`数据库表里找不到 E${DB_RENAME_ROW} 姓名格子`);
  if (!dbIdRe.test(dbXml)) throw new Error(`数据库表里找不到 F${DB_RENAME_ROW} 身份证格子`);
  const ssXml = await zip.file("xl/sharedStrings.xml").async("string");
  const uniqueCount = Number(ssXml.match(/uniqueCount="(\d+)"/)?.[1] ?? ssXml.split("<si>").length - 1);
  const totalCount = Number(ssXml.match(/ count="(\d+)"/)?.[1] ?? 0);
  const newSsXml = ssXml
    .replace(/uniqueCount="\d+"/, `uniqueCount="${uniqueCount + 2}"`)
    .replace(/ count="\d+"/, ` count="${totalCount + 2}"`)
    .replace("</sst>", `<si><t>${DB_FAKE_NAME}</t></si><si><t>${DB_FAKE_ID}</t></si></sst>`);
  zip.file("xl/sharedStrings.xml", newSsXml);
  const dbXml2 = dbXml
    .replace(dbNameRe, `<c r="E${DB_RENAME_ROW}"$1><v>${uniqueCount}</v></c>`)
    .replace(dbIdRe, `<c r="F${DB_RENAME_ROW}"$1><v>${uniqueCount + 1}</v></c>`);
  zip.file(dbPathXml, dbXml2);
  writeFileSync(tmpTemplate, await zip.generateAsync({ type: "nodebuffer" }));

  // ---------- ③ 库副本 + 切到临时目录跑真导出 ----------
  const tmpDb = join(tmp, "hr.db");
  copyFileSync(dbPath, tmpDb);
  // WAL 模式的库还有 -wal/-shm 两个伴生文件，有就一起拷，不然副本可能读不到最新提交
  for (const suffix of ["-wal", "-shm"]) {
    if (existsSync(dbPath + suffix)) copyFileSync(dbPath + suffix, tmpDb + suffix);
  }
  process.env.DATABASE_URL = `file:${tmpDb}`;
  process.chdir(tmp);
  // 2026-12-02 修 M-2：绝对路径直接 import 在 Windows 上会被当成 URL scheme
  //（C:\… → c:），必须经 pathToFileURL 转成 file:// 才跨平台。
  const { exportExcel, LAYOUT } = await import(
    pathToFileURL(join(repoRoot, "lib", "excel-export-service.ts")).href
  );
  const nameCol = LAYOUT[SHEET].nameCol;
  assert.strictEqual(
    nameCol,
    NAME_COL,
    `LAYOUT 社保姓名列变了（${NAME_COL} → ${nameCol}），同步改脚本顶部的 NAME_COL`
  );
  const { buffer, stats } = await exportExcel();
  const siStat = stats.find((s) => s.sheet === SHEET);
  console.log(`导出统计：${siStat?.note ?? "(无)"}`);

  // ---------- ④ 读导出结果，逐行断言 ----------
  const outWb = new ExcelJS.Workbook();
  await outWb.xlsx.load(buffer);
  const outWs = outWb.getWorksheet(SHEET);
  if (!outWs) throw new Error("导出结果里没有「社保总名单」");
  const outNames = new Map();
  for (let r = 2; r <= outWs.rowCount; r++) {
    const v = outWs.getRow(r).getCell(nameCol).value;
    if (v !== null && v !== undefined && String(v).trim() !== "") {
      outNames.set(r, String(v).trim());
    }
  }

  check("E1", `空行以下的人各回各行（${GAP_ROW + 1}–${lastNameRow} 行与模板一致）`, () => {
    for (const [r, name] of origNames) {
      if (r === GAP_ROW) continue;
      assert.strictEqual(outNames.get(r), name, `第 ${r} 行应为「${name}」，实为「${outNames.get(r) ?? "(空)"}」`);
    }
  });
  check("E2", `被抠掉的第 ${GAP_ROW} 行是空的`, () => {
    assert.strictEqual(outNames.get(GAP_ROW), undefined);
  });
  check("E3", `被抠掉的「${gapName}」追加到最后一行之后（第 ${lastNameRow + 1} 行）`, () => {
    assert.strictEqual(outNames.get(lastNameRow + 1), gapName);
  });
  check("E4", "追加行之后再无数据", () => {
    const beyond = [...outNames.keys()].filter((r) => r > lastNameRow + 1);
    assert.deepStrictEqual(beyond, []);
  });
  check("E5", `导出人数 = 模板人数（${origNames.size} 人）`, () => {
    assert.strictEqual(outNames.size, origNames.size);
  });
  check("E6", "导出报告写了“追加 1 条”", () => {
    assert.ok(siStat && siStat.note.includes("1 条追加到表后"), `报告实为：${siStat?.note ?? "(无)"}`);
  });

  // ---------- ⑤ 数据库分支：改名那行留空、报告写空行计数（锁 M-3） ----------
  // 注意：不要断言“那个人追加到表后”——数据库表有 168 个重名，改名那行的记录
  // 可能被另一行同名行取走（appended=0），追加数是数据相关的。M-3 要锁的是
  // “空行计数出现在报告里”，以及“改名只空了那一行、别处没丢数据”。
  const dbStat = stats.find((s) => s.sheet === DB_SHEET);
  const dbNameCol = LAYOUT[DB_SHEET].nameCol;
  const outDbWs = outWb.getWorksheet(DB_SHEET);
  if (!outDbWs) throw new Error("导出结果里没有「数据库」");
  const outDbNames = new Map();
  for (let r = 3; r <= outDbWs.rowCount; r++) {
    const v = outDbWs.getRow(r).getCell(dbNameCol).value;
    if (v !== null && v !== undefined && String(v).trim() !== "") {
      outDbNames.set(r, String(v).trim());
    }
  }
  check("E7", `数据库改名行（第 ${DB_RENAME_ROW} 行）是空的`, () => {
    assert.strictEqual(outDbNames.get(DB_RENAME_ROW), undefined);
  });
  check("E8", "数据库导出报告写了空行计数（“N 行未匹配到记录”）", () => {
    assert.ok(
      dbStat && /(\d+) 行未匹配到记录/.test(dbStat.note),
      `报告实为：${dbStat?.note ?? "(无)"}`
    );
  });
  check("E9", "数据库导出人数 = 模板人数 − 空行数 + 追加数（报告计数与实际输出一致）", () => {
    // 模板 2041 人里本来就有 18 行配不上（干净导出也是 18），改名又加 1 行 → 19；
    // 追加数是数据相关的（本轮为 0）。用报告里的数反推，计数错了就露馅。
    const missing = Number(dbStat?.note.match(/(\d+) 行未匹配到记录/)?.[1] ?? 0);
    const appended = Number(dbStat?.note.match(/另有 (\d+) 条追加到表后/)?.[1] ?? 0);
    assert.strictEqual(
      outDbNames.size,
      origDbNames.size - missing + appended,
      `导出 ${outDbNames.size} 人，模板 ${origDbNames.size} 人，报告空 ${missing} 行、追加 ${appended} 条`
    );
  });
} finally {
  // 先切回仓库根目录再删临时目录：Windows 上删不掉当前工作目录
  try {
    process.chdir(repoRoot);
  } catch {}
  rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n${pass} 通过，${fail} 失败`);
if (fail > 0) {
  console.log(failures.join("\n"));
  process.exit(1);
}
