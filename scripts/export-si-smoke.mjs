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
 *   库里没有的名字“测试甲”、身份证改成一个假号，该行应为空、报告里空行数比干净
 *   导出多 1 行（干净导出本来就有 18 行配不上，不是 0），且导出人数 = 模板人数
 *   − 空行数 + 追加数（报告计数与实际输出互相核对）。追加数是数据相关的——导入
 *   的员工带 importBatch，按规则不追加，所以本轮追加数是 0，不硬断言它是 1。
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
import { join, resolve, dirname, isAbsolute } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SHEET = "社保总名单";
const GAP_ROW = 30; // 在模板中间抠掉的姓名行（须在原模板里有名字）
const DB_SHEET = "数据库";
const DB_RENAME_ROW = 100; // 数据库表里改名的行（须在原模板里有名字）
const DB_FAKE_NAME = "测试甲"; // 库里没有的名字，改名后该行配不上记录
const DB_FAKE_ID = "110000200001010001"; // 库里没有的身份证号（改名必须连身份证一起改，见 ②b）
// 社保姓名列 = LAYOUT["社保总名单"].nameCol（= 3）；数据库姓名列 = LAYOUT["数据库"].nameCol（= 5）。
// 导出服务在步骤③才 import，这里先用常量，步骤③会断言它们与 LAYOUT 一致，
// 改 LAYOUT 时这里会立刻报错提醒。
const NAME_COL = 3;
const DB_NAME_COL = 5;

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
// 2026-12-02 修（第四次复查 medium 1）：DATABASE_URL 里的相对 file: 路径，Prisma
// 是按 schema 所在目录（prisma/）解析的，不是按仓库根目录。.env.example 的正值是
// file:../data/hr.db → <仓库>/data/hr.db；按仓库根目录解会跑到仓库的上一级去。
// 环境变量指的地方不存在时不直接报错，继续往候选列表里找（并写一句警告），
// 免得一个过期的环境变量把脚本堵死。
function resolveDbPath() {
  const fromArg = arg("--db");
  if (fromArg) return resolve(fromArg);
  const envUrl = process.env.DATABASE_URL;
  if (envUrl) {
    // 2026-12-02（第五次复查 medium）：绝对路径必须原样用——path.join 不会在绝对
    // 段上复位，file:/abs/path/hr.db 会被拼成 <仓库>/prisma/abs/path/hr.db，
    // 找不着就悄悄丢了环境变量、改用候选库，正是本轮要杜绝的“测了别的库”。
    const raw = envUrl.replace(/^file:/, "");
    const p = isAbsolute(raw) ? raw : resolve(join(repoRoot, "prisma"), raw);
    if (existsSync(p)) return p;
    console.warn(`警告：DATABASE_URL 指向的库不存在（${p}），继续按默认找法找`);
  }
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
// 2026-12-02（第四次复查 minor 6）：写清楚这次用的是哪份模板、哪个库——
// 盒子上 ./data/hr.db 和 ./prisma/data/hr.db 可能同时存在，读错了旧库测试会悄悄变味。
console.log(`模板：${templatePath}`);
console.log(`库：${dbPath}`);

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
    const v = origDbWs.getRow(r).getCell(DB_NAME_COL).value; // 数据库姓名列 = 5（LAYOUT["数据库"].nameCol）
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
  // （两个都要改：改名后同名桶是空的，①②③ 本来就找不到那条记录；假身份证真正
  // 拦住的是 ⓪b 的 idConflict——模板身份证与库里那条记录的身份证不同，⓪b 才不
  // 会把行号对上的记录抓回来。只改名不改身份证时，若那人的名字在模板里是唯一的，
  // ⓪b 会把记录取回，E100 那行就空不了。）
  const dbPathXml = await sheetXmlPath(DB_SHEET);
  const dbXml = await zip.file(dbPathXml).async("string");
  const dbNameRe = new RegExp(`<c r="E${DB_RENAME_ROW}"([^>]*)><v>(\\d+)</v></c>`);
  const dbIdRe = new RegExp(`<c r="F${DB_RENAME_ROW}"([^>]*)><v>(\\d+)</v></c>`);
  if (!dbNameRe.test(dbXml)) throw new Error(`数据库表里找不到 E${DB_RENAME_ROW} 姓名格子`);
  if (!dbIdRe.test(dbXml)) throw new Error(`数据库表里找不到 F${DB_RENAME_ROW} 身份证格子`);
  // 2026-12-02（第四次复查 minor 4）：共享字符串表的操作先断言前提再动手——
  // 必须有 </sst>、uniqueCount 属性、E100/F100 确实是共享字符串格子（t="s"）。
  // 否则写进去的索引可能是错的：格子若存的是数字，改完会变成一个几千的数，
  // 测试照样绿（名字对不上），但“假身份证”其实根本没写进去。
  if (!new RegExp(`E${DB_RENAME_ROW}"[^>]*t="s"`).test(dbXml)) {
    throw new Error(`E${DB_RENAME_ROW} 不是共享字符串格子，换个行`);
  }
  if (!new RegExp(`F${DB_RENAME_ROW}"[^>]*t="s"`).test(dbXml)) {
    throw new Error(`F${DB_RENAME_ROW} 不是共享字符串格子，换个行`);
  }
  const ssXml = await zip.file("xl/sharedStrings.xml").async("string");
  if (!ssXml.includes("</sst>") || !/uniqueCount="\d+"/.test(ssXml)) {
    throw new Error("共享字符串表格式不对（没有 </sst> 或 uniqueCount），无法追加");
  }
  const uniqueCount = Number(ssXml.match(/uniqueCount="(\d+)"/)[1]);
  const totalCount = Number(ssXml.match(/ count="(\d+)"/)?.[1] ?? 0);
  const newSsXml = ssXml
    .replace(/uniqueCount="\d+"/, `uniqueCount="${uniqueCount + 2}"`)
    .replace(/ count="\d+"/, ` count="${totalCount + 2}"`)
    .replace("</sst>", `<si><t>${DB_FAKE_NAME}</t></si><si><t>${DB_FAKE_ID}</t></si></sst>`);
  if (!newSsXml.includes(`<si><t>${DB_FAKE_NAME}</t></si>`)) {
    throw new Error("往共享字符串表里追加失败");
  }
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
  // 2026-12-02（第四次复查 minor 5/7）：列号断言也走 check()，失败时记成 ✗ 而不是
  // 直接抛栈；数据库姓名列同样加一个（此前只有社保有，数据库还写死 5）。
  check("E0a", "社保姓名列与 LAYOUT 一致", () => {
    assert.strictEqual(
      nameCol,
      NAME_COL,
      `LAYOUT 社保姓名列变了（${NAME_COL} → ${nameCol}），同步改脚本顶部的 NAME_COL`
    );
  });
  check("E0b", "数据库姓名列与 LAYOUT 一致", () => {
    assert.strictEqual(
      LAYOUT[DB_SHEET].nameCol,
      DB_NAME_COL,
      `LAYOUT 数据库姓名列变了（${DB_NAME_COL} → ${LAYOUT[DB_SHEET].nameCol}），同步改脚本顶部的 DB_NAME_COL`
    );
  });
  // E0 前提（第四次复查 medium 2）：E7 能成立，要求库里第 100 行那条记录的身份证
  // 非空——若身份证为空，⓪b 的 idConflict 拦不住，记录会被抓回那行，E7 就红了。
  // 先验再测，免得数据一换、E7 莫名其妙红了还不知道是前提变了。
  const { PrismaClient } = await import("@prisma/client");
  const pre = new PrismaClient();
  let dbRow100;
  try {
    dbRow100 = await pre.employee.findFirst({
      where: { sourceRowNo: DB_RENAME_ROW },
      select: { name: true, idCardNo: true },
    });
  } finally {
    await pre.$disconnect();
  }
  check("E0", `前提：库里第 ${DB_RENAME_ROW} 行的记录存在且身份证非空`, () => {
    assert.ok(dbRow100, `库里没有 sourceRowNo=${DB_RENAME_ROW} 的记录`);
    assert.ok(
      dbRow100.idCardNo,
      `库里 sourceRowNo=${DB_RENAME_ROW} 的记录（${dbRow100.name}）身份证为空，E7 的 ⓪b 拦不住`
    );
  });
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
    // 下限 guard：导出 0 人时等式也能成立（0 = 2041 − 2041 + 0），那是拿错库的
    // 空跑，必须先拦住。
    assert.ok(outDbNames.size > 0, "数据库导出 0 人——库可能拿错了");
    const missing = Number(dbStat?.note.match(/(\d+) 行未匹配到记录/)?.[1] ?? 0);
    const appended = Number(dbStat?.note.match(/另有 (\d+) 条追加到表后/)?.[1] ?? 0);
    assert.strictEqual(
      outDbNames.size,
      origDbNames.size - missing + appended,
      `导出 ${outDbNames.size} 人，模板 ${origDbNames.size} 人，报告空 ${missing} 行、追加 ${appended} 条`
    );
  });

  // ---------- ⑥ 2026-12-02 对比跟进：招聘/薪资镜像列 + 离职多段匹配 ----------
  // 模板的招聘/薪资/离职表没被 ② 的改动碰过（只改了社保 C30 与数据库 E100/F100），
  // 这里直接拿原模板的缓存值当期望值，断言“导出 = 人工表”。
  const cellText = (ws, r, c) => {
    const v = ws.getRow(r).getCell(c).value;
    if (v === null || v === undefined) return "";
    if (v instanceof Date) return v.toISOString().slice(0, 10);
    if (typeof v === "object") {
      if ("result" in v) return String(v.result ?? "").trim(); // 公式：取缓存值
      // 公式无缓存结果（算出来是空，如廖谢锋薪资第 7 列）→ 空；其余对象取文本或按空
      if (Array.isArray(v.richText)) return v.richText.map((t) => t.text ?? "").join("").trim();
      if (typeof v.text === "string") return v.text.trim();
      return "";
    }
    return String(v).trim();
  };
  const cellDate = (ws, r, c) => {
    const t = cellText(ws, r, c);
    const m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/.exec(t);
    return m ? `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}` : t;
  };
  const rowsByName = (ws, nameCol, fromRow, name) => {
    const rows = [];
    for (let r = fromRow; r <= ws.rowCount; r++) {
      if (cellText(ws, r, nameCol) === name) rows.push(r);
    }
    return rows;
  };
  const tplSalaryWs = origWb.getWorksheet("薪资表");
  const tplRecruitWs = origWb.getWorksheet("招聘面试登记表");
  const tplResignWs = origWb.getWorksheet("离职");
  const outSalaryWs = outWb.getWorksheet("薪资表");
  const outRecruitWs = outWb.getWorksheet("招聘面试登记表");
  const outResignWs = outWb.getWorksheet("离职");
  if (!tplSalaryWs || !tplRecruitWs || !tplResignWs) throw new Error("模板里没有 薪资表/招聘面试登记表/离职");
  if (!outSalaryWs || !outRecruitWs || !outResignWs) throw new Error("导出结果里没有 薪资表/招聘面试登记表/离职");
  // 招聘姓名列 2、薪资姓名列 4（写回侧 RECRUIT_COLUMNS / SALARY_COLUMNS 的列序）；
  // 离职姓名列走 LAYOUT。数据起始行走 LAYOUT。
  const SALARY_NAME_COL = 4;
  const RECRUIT_NAME_COL = 2;
  const resignNameCol = LAYOUT["离职"].nameCol;
  const salaryStart = LAYOUT["薪资表"].dataStart;
  const recruitStart = LAYOUT["招聘面试登记表"].dataStart;
  const resignStart = LAYOUT["离职"].dataStart;

  check("E10", "薪资表第 7 列「备注」= 人工表的薪资条款，不是库备注（地址）", () => {
    const rows = rowsByName(tplSalaryWs, SALARY_NAME_COL, salaryStart, "周达维");
    assert.strictEqual(rows.length, 1, `模板薪资表里周达维应有 1 行，实有 ${rows.length} 行`);
    const r = rows[0];
    const tplVal = cellText(tplSalaryWs, r, 7);
    assert.ok(tplVal.includes("首月保障"), `模板薪资表周达维第 7 列不是薪资条款，实为「${tplVal}」`);
    assert.strictEqual(cellText(outSalaryWs, r, 7), tplVal, `导出第 7 列应为「${tplVal}」`);
  });
  check("E11", "薪资表序号沿用原名单（跳过 148），不重排", () => {
    const tplSeqs = [];
    const outSeqs = [];
    for (let r = salaryStart; r <= tplSalaryWs.rowCount; r++) {
      if (cellText(tplSalaryWs, r, SALARY_NAME_COL) === "") continue;
      tplSeqs.push(cellText(tplSalaryWs, r, 1));
      outSeqs.push(cellText(outSalaryWs, r, 1));
    }
    assert.ok(tplSeqs.length > 0, "模板薪资表读不到序号");
    assert.deepStrictEqual(outSeqs, tplSeqs, "导出薪资表序号与原名单不一致（重排了）");
  });
  check("E12", "招聘/薪资的证件列没有 \"0\"（无证件留空，不写 0）", () => {
    const zeros = [];
    for (let r = recruitStart; r <= outRecruitWs.rowCount; r++) {
      for (const c of [12, 13]) {
        if (cellText(outRecruitWs, r, c) === "0") zeros.push(`招聘 R${r} C${c}`);
      }
    }
    for (let r = salaryStart; r <= outSalaryWs.rowCount; r++) {
      for (const c of [10, 11]) {
        if (cellText(outSalaryWs, r, c) === "0") zeros.push(`薪资 R${r} C${c}`);
      }
    }
    assert.deepStrictEqual(zeros, []);
  });
  check("E13", "招聘表第 4 列「职位」= 面试时的职位，不被库里当前工种覆盖", () => {
    const rows = rowsByName(tplRecruitWs, RECRUIT_NAME_COL, recruitStart, "李海洋");
    assert.strictEqual(rows.length, 1, `模板招聘表里李海洋应有 1 行，实有 ${rows.length} 行`);
    const r = rows[0];
    const tplVal = cellText(tplRecruitWs, r, 4);
    assert.strictEqual(tplVal, "技术店长", `模板招聘表李海洋第 4 列应为「技术店长」，实为「${tplVal}」`);
    assert.strictEqual(cellText(outRecruitWs, r, 4), tplVal, `导出第 4 列应为「${tplVal}」`);
  });
  check("E14", "离职表魏祖凯三行各分一段（2021-06-26 / 2022-05-01 / 2023-12-24），不重复", () => {
    const rows = rowsByName(outResignWs, resignNameCol, resignStart, "魏祖凯");
    assert.deepStrictEqual(rows, [169, 525, 943], `导出离职表里魏祖凯应在 169/525/943 行，实为 ${JSON.stringify(rows)}`);
    assert.deepStrictEqual(
      rows.map((r) => cellDate(outResignWs, r, 3)),
      ["2021-06-26", "2022-05-01", "2023-12-24"]
    );
  });
  check("E15", "离职表袁斯荣 R144 入职日期 = 2020-07-02（不配到在职那条，不留空）", () => {
    assert.strictEqual(cellText(outResignWs, 144, resignNameCol), "袁斯荣");
    assert.strictEqual(cellDate(outResignWs, 144, 3), "2020-07-02");
  });
  check("E16", "薪资表第 7 列「备注」：镜像空白时写空，不回退到库备注（银行卡号/地址）", () => {
    const rows = rowsByName(tplSalaryWs, SALARY_NAME_COL, salaryStart, "廖谢锋");
    assert.strictEqual(rows.length, 1, `模板薪资表里廖谢锋应有 1 行，实有 ${rows.length} 行`);
    const r = rows[0];
    assert.strictEqual(cellText(tplSalaryWs, r, 7), "", `模板薪资表廖谢锋第 7 列应为空，实为「${cellText(tplSalaryWs, r, 7)}」`);
    assert.strictEqual(cellText(outSalaryWs, r, 7), "", `导出第 7 列应为空（镜像空白），实为「${cellText(outSalaryWs, r, 7)}」`);
  });
  check("E17", "离职表陈岩松 R810 入职日期 = 2023-04-09（复用第一段，不取无认领的 2024-02-29）", () => {
    assert.strictEqual(cellText(outResignWs, 810, resignNameCol), "陈岩松");
    assert.strictEqual(cellDate(outResignWs, 810, 3), "2023-04-09");
  });
  check("E18", "数据库杨兆健 R1687 不空白（无入职日期无身份证，只剩电话时取未认领的 2015）", () => {
    assert.strictEqual(outDbNames.get(1687), "杨兆健", `数据库第 1687 行应为「杨兆健」，实为「${outDbNames.get(1687) ?? "(空)"}」`);
  });
  check("E19", "离职表刘超勇 R567 入职日期 = 2020-03-15（用户定：改回复用，跟人工表一样）", () => {
    assert.strictEqual(cellText(outResignWs, 567, resignNameCol), "刘超勇");
    assert.strictEqual(cellDate(outResignWs, 567, 3), "2020-03-15");
  });
  check("E20", "离职表邹旭敏 R1128 入职日期 = 2023-07-01（用户定：改回复用，跟人工表一样）", () => {
    assert.strictEqual(cellText(outResignWs, 1128, resignNameCol), "邹旭敏");
    assert.strictEqual(cellDate(outResignWs, 1128, 3), "2023-07-01");
  });

  // ---------- ⑦ 2026-12-04 三修：编制表门店名不为空（锁合并单元格修 + 南昌3店排除） ----------
  // 模板合计行 A40:B40 是合并单元格，修前门店名写进 B 列合并从格被 putCell 拒绝，
  // 南昌崇仁人民大道店名字为空；修后导出前先取消数据区 A/B 列合并。
  // 同时锁南昌3店排除：编制表应为 36 家门店，不含南昌崇仁/抚河中路/乐安新二中。
  check("E21", "编制表 36 家门店、门店名全部非空且不含南昌3店", () => {
    const hcWs = outWb.getWorksheet("门店人员编制");
    if (!hcWs) throw new Error("导出结果里没有「门店人员编制」");
    const names = [];
    for (let r = 4; r <= hcWs.rowCount; r++) {
      if (String(hcWs.getRow(r).getCell(1).value ?? "").includes("合计")) break;
      const v = hcWs.getRow(r).getCell(2).value;
      names.push(v === null || v === undefined ? "" : String(v).trim());
    }
    assert.strictEqual(names.length, 36, `编制门店数应为 36，实为 ${names.length}`);
    const blanks = names.map((n, i) => (n === "" ? 4 + i : -1)).filter((x) => x >= 0);
    assert.deepStrictEqual(blanks, [], `编制表门店名为空的行：${blanks.join("、")}`);
    const nc3 = names.filter((n) =>
      ["南昌崇仁人民大道店", "南昌抚河中路店", "抚州乐安新二中店"].includes(n)
    );
    assert.deepStrictEqual(nc3, [], `南昌3店不应出现在编制表，实有：${nc3.join("、")}`);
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
