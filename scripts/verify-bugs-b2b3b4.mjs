/**
 * B3/B4 回归验证（2026-12-03 全功能测试跟进）
 *
 * 在本地数据库副本上验证：
 * - B3：软删除后 getEmployeeById 仍返回员工（含 deletedAt），详情页据此显示
 *   「已停用」徽标与「恢复档案」按钮（OpenCode 复查 M1）；接口层 404 由
 *   GET /api/employees/:id 路由保证（本脚本不测 HTTP 层）。
 * - B4：changeEmployeeStatus 改离职自动填离职日期（今天）；改回在职清空离职日期
 *
 * B2（导入收敛）不在本脚本测：收敛事务 + 补偿 + ConvergenceError/207 的
 * 正确性由代码走查与 OpenCode 复查覆盖；本地 Prisma 客户端过期，
 * 导入提交在本地本就跑不通。
 *
 * 用法：DATABASE_URL=file:/path/to/copy.db npx tsx scripts/verify-bugs-b2b3b4.mjs
 * 只动 DATABASE_URL 指向的副本，绝不指生产库。
 */
import assert from "node:assert";

const { prisma } = await import("../lib/prisma.ts");
const { getEmployeeById, changeEmployeeStatus, softDeleteEmployee, restoreEmployee } = await import(
  "../lib/employee-service.ts"
);

let pass = 0;
let fail = 0;
const failures = [];
function check(id, title, fn) {
  return (async () => {
    try {
      await fn();
      pass++;
      console.log(`  ✓ ${id} ${title}`);
    } catch (e) {
      fail++;
      failures.push(`${id} ${title} —— ${e.message}`);
      console.log(`  ✗ ${id} ${title} —— ${e.message}`);
    }
  })();
}

const dbUrl = process.env.DATABASE_URL ?? "";
if (!dbUrl) {
  console.error("请传 DATABASE_URL=file:/path/to/copy.db（只指副本）");
  process.exit(2);
}

// 取一名在职员工做 B4 测试（不改生产数据，只动副本）
const victim = await prisma.employee.findFirst({
  where: { deletedAt: null, status: "ACTIVE", hireDate: { not: null } },
  select: { id: true, name: true, status: true, resignDate: true },
});
assert.ok(victim, "副本里没有在职员工");

await check("B3-1", "软删除后 getEmployeeById 仍返回员工且 deletedAt 非空（详情页可显示已停用 + 恢复按钮）", async () => {
  await softDeleteEmployee(victim.id, "test");
  const got = await getEmployeeById(victim.id);
  assert.ok(got, "详情页需要读到已停用员工，否则恢复入口就断了（M1）");
  assert.ok(got.deletedAt, "deletedAt 应非空");
  // 恢复，免得影响后面的 B4 测试
  await restoreEmployee(victim.id, "test");
  const back = await getEmployeeById(victim.id);
  assert.ok(back, "恢复后应能再查到");
  assert.strictEqual(back.deletedAt, null);
});

await check("B4-1", "改离职自动填离职日期（今天，UTC 零点）", async () => {
  assert.strictEqual(victim.resignDate, null);
  const r = await changeEmployeeStatus([victim.id], "RESIGNED", "test");
  assert.strictEqual(r.changed, 1);
  const after = await prisma.employee.findUnique({ where: { id: victim.id }, select: { status: true, resignDate: true } });
  assert.strictEqual(after.status, "RESIGNED");
  assert.ok(after.resignDate, "离职日期应已自动填");
  const today = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate()));
  assert.strictEqual(after.resignDate.getTime(), today.getTime());
});

await check("B4-2", "改回在职清空离职日期", async () => {
  const r = await changeEmployeeStatus([victim.id], "ACTIVE", "test");
  assert.strictEqual(r.changed, 1);
  const after = await prisma.employee.findUnique({ where: { id: victim.id }, select: { status: true, resignDate: true } });
  assert.strictEqual(after.status, "ACTIVE");
  assert.strictEqual(after.resignDate, null);
});

await check("B4-3", "2026-12-03 OpenCode 复查 M2：取消离职时历史记录离职日期、原因、原始日期三项", async () => {
  // 先给员工造一个带原因的离职状态（模拟导入行：有原因/原始日期）
  await prisma.employee.update({
    where: { id: victim.id },
    data: { status: "RESIGNED", resignDate: new Date(Date.UTC(2026, 0, 15)), resignReason: "个人原因", resignDateRaw: "2026-01-15" },
  });
  // 记下当前历史的最大 id，只认本次改状态新写的记录（否则 B4-1/B4-2
  // 已写的 resignDate 历史会让断言假通过——OpenCode 复查 N3）。
  const maxBefore = await prisma.employeeHistory.aggregate({ _max: { id: true } });
  const floorId = maxBefore._max.id ?? 0;
  const r = await changeEmployeeStatus([victim.id], "ACTIVE", "test");
  assert.strictEqual(r.changed, 1);
  const after = await prisma.employee.findUnique({
    where: { id: victim.id },
    select: { status: true, resignDate: true, resignReason: true, resignDateRaw: true },
  });
  assert.strictEqual(after.status, "ACTIVE");
  assert.strictEqual(after.resignDate, null);
  assert.strictEqual(after.resignReason, null);
  assert.strictEqual(after.resignDateRaw, null);
  // 本次改动新写的三条历史：旧值 → null（只认 id 大于 floor 的新记录）
  const hist = await prisma.employeeHistory.findMany({
    where: { employeeId: victim.id, id: { gt: floorId }, fieldName: { in: ["resignDate", "resignReason", "resignDateRaw"] } },
    select: { fieldName: true, oldValue: true, newValue: true },
  });
  const byField = new Map(hist.map((h) => [h.fieldName, h]));
  assert.strictEqual(byField.get("resignDate")?.oldValue, "2026-01-15");
  assert.strictEqual(byField.get("resignDate")?.newValue, null);
  assert.strictEqual(byField.get("resignReason")?.oldValue, "个人原因");
  assert.strictEqual(byField.get("resignReason")?.newValue, null);
  assert.strictEqual(byField.get("resignDateRaw")?.oldValue, "2026-01-15");
  assert.strictEqual(byField.get("resignDateRaw")?.newValue, null);
});

console.log(`\n${pass} 通过，${fail} 失败`);
if (fail > 0) {
  console.log(failures.join("\n"));
  process.exit(1);
}
await prisma.$disconnect();
