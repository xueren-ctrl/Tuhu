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
 *
 * 用法：
 *   npm run test:export-si
 *   npx tsx scripts/export-si-smoke.mjs --template ./途虎HR人员登记.xlsx --db ./prisma/data/hr.db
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
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const SHEET = "社保总名单";
const GAP_ROW = 30; // 在模板中间抠掉的姓名行（须在原模板里有名字）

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
const templatePath = resolve(arg("--template", join(process.cwd(), "途虎HR人员登记.xlsx")));
const dbPath = resolve(
  arg("--db", process.env.DATABASE_URL?.replace(/^file:/, "") || join(process.cwd(), "prisma", "data", "hr.db"))
);
if (!existsSync(templatePath)) {
  console.error(`模板不存在：${templatePath}（用 --template 指定）`);
  process.exit(1);
}
if (!existsSync(dbPath)) {
  console.error(`库不存在：${dbPath}（用 --db 指定，或设 DATABASE_URL）`);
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
    const v = origWs.getRow(r).getCell(3).value;
    if (v !== null && v !== undefined && String(v).trim() !== "") {
      origNames.set(r, String(v).trim());
    }
  }
  if (origNames.size === 0) throw new Error("原模板社保表读不到姓名");
  if (!origNames.has(GAP_ROW)) throw new Error(`原模板第 ${GAP_ROW} 行没有姓名，换个 GAP_ROW`);
  const lastNameRow = Math.max(...origNames.keys());
  const gapName = origNames.get(GAP_ROW);
  console.log(`原模板社保 ${origNames.size} 人（行 ${Math.min(...origNames.keys())}–${lastNameRow}），抠掉第 ${GAP_ROW} 行「${gapName}」造空行`);

  // ---------- ② 模板副本：用 JSZip 只删 C30 一个格子，其他字节原样 ----------
  const tmpTemplate = join(tmp, "途虎HR人员登记.xlsx");
  copyFileSync(templatePath, tmpTemplate);
  const zip = await JSZip.loadAsync(readFileSync(tmpTemplate));
  const wbXml = await zip.file("xl/workbook.xml").async("string");
  const rid = wbXml.match(new RegExp(`<sheet name="${SHEET}"[^>]*r:id="(rId\\d+)"`))?.[1];
  if (!rid) throw new Error(`workbook.xml 里找不到「${SHEET}」`);
  const relsXml = await zip.file("xl/_rels/workbook.xml.rels").async("string");
  const target = relsXml.match(new RegExp(`Id="${rid}"[^>]*Target="([^"]+)"`))?.[1];
  if (!target) throw new Error(`rels 里找不到 ${rid} 的 Target`);
  const sheetPath = target.startsWith("xl/") ? target : `xl/${target}`;
  const sheetXml = await zip.file(sheetPath).async("string");
  const cellRe = new RegExp(`<c r="C${GAP_ROW}"[^>]*(?:/>|>[\\s\\S]*?</c>)`);
  if (!cellRe.test(sheetXml)) throw new Error(`社保表里找不到 C${GAP_ROW} 格子`);
  zip.file(sheetPath, sheetXml.replace(cellRe, ""));
  const { writeFileSync } = await import("node:fs");
  writeFileSync(tmpTemplate, await zip.generateAsync({ type: "nodebuffer" }));

  // ---------- ③ 库副本 + 切到临时目录跑真导出 ----------
  const tmpDb = join(tmp, "hr.db");
  copyFileSync(dbPath, tmpDb);
  process.env.DATABASE_URL = `file:${tmpDb}`;
  process.chdir(tmp);
  const { exportExcel, LAYOUT } = await import(
    join(repoRoot, "lib", "excel-export-service.ts")
  );
  const nameCol = LAYOUT[SHEET].nameCol;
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
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n${pass} 通过，${fail} 失败`);
if (fail > 0) {
  console.log(failures.join("\n"));
  process.exit(1);
}
