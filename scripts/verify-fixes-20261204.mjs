/**
 * 2026-12-04 三修回归验证（J列邀约 + 编制空白行 + 南昌3店排除）
 *
 * 在本地数据库副本上验证：
 * - F1：流失率 J 列邀约数量——getAttrition({month:"2026-11"}).summary.invitesTotal
 *   应为 34（人工表合计）。此前 getInvitesByRecruiter 读 cells[14]（越界恒为
 *   undefined），邀约全表恒为 0；修后读 cells[13]（N 列招聘人）。
 * - F2：编制表排除南昌3店——getStoreHeadcount() 应为 36 行、合计 421 人，
 *   且不含 storeId 11/12/32（南昌崇仁人民大道店/南昌抚河中路店/抚州乐安新二中店）。
 *   修前为 39 行、426 人。
 * - F3：编制表门店名空白（模板合计行 A40:B40 合并单元格吞掉 B 列）由
 *   export-si-smoke.mjs 的 E21 锁（全量导出断言），不在本脚本测（本脚本不跑导出）。
 *
 * 用法：npx tsx scripts/verify-fixes-20261204.mjs [--db <db文件>]
 *   不传 --db 时默认用仓库测试库 backups/hr-switched-20261201-2330-postsifix.db
 *   的副本（期望值 34 / 36 行 / 421 人就是按该库算的）。只动副本，绝不指生产库。
 */
import assert from "node:assert";
import { copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const repoRoot = resolve(new URL(".", import.meta.url).pathname, "..");
const DEFAULT_DB = join(repoRoot, "backups", "hr-switched-20261201-2330-postsifix.db");

function arg(name, def) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : def;
}

const dbArg = arg("--db", process.env.DATABASE_URL?.replace(/^file:/, "") || "");
const srcDb = dbArg ? resolve(dbArg) : DEFAULT_DB;
if (!existsSync(srcDb)) {
  console.error(`找不到测试库：${srcDb}`);
  process.exit(2);
}
const tmp = mkdtempSync(join(tmpdir(), "tuhu-fixes-"));
const dbCopy = join(tmp, "hr-test.db");
copyFileSync(srcDb, dbCopy);
process.env.DATABASE_URL = `file:${dbCopy}`;

const { getAttrition } = await import("../lib/attrition-service.ts");
const { getStoreHeadcount } = await import("../lib/headcount-service.ts");

let pass = 0;
let fail = 0;
const failures = [];
async function check(id, title, fn) {
  try {
    await fn();
    pass++;
    console.log(`  ✓ ${id} ${title}`);
  } catch (e) {
    fail++;
    failures.push(`${id} ${title} —— ${e.message}`);
    console.log(`  ✗ ${id} ${title} —— ${e.message}`);
  }
}

try {
  await check("F1", "2026-11 流失率邀约合计 = 34（人工表合计；修前为 0）", async () => {
    const attr = await getAttrition({ month: "2026-11" });
    assert.strictEqual(
      attr.summary.invitesTotal,
      34,
      `邀约合计应为 34，实为 ${attr.summary.invitesTotal}`
    );
  });

  await check("F2", "编制表 36 行、合计 421 人、不含南昌3店（修前 39 行、426 人）", async () => {
    const hc = await getStoreHeadcount();
    assert.strictEqual(hc.rows.length, 36, `编制行数应为 36，实为 ${hc.rows.length}`);
    assert.strictEqual(
      hc.summary.currentTotal,
      421,
      `编制合计应为 421，实为 ${hc.summary.currentTotal}`
    );
    const nc3 = hc.rows.filter((r) => [11, 12, 32].includes(r.storeId));
    assert.deepStrictEqual(
      nc3.map((r) => r.storeName),
      [],
      `南昌3店不应出现在编制表，实有：${nc3.map((r) => r.storeName).join("、")}`
    );
  });
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n${pass} 通过，${fail} 失败`);
if (fail > 0) {
  console.log(failures.join("\n"));
  process.exit(1);
}
