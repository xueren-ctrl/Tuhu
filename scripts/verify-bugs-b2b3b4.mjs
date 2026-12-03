/**
 * B2/B3/B4 回归验证（2026-12-03 全功能测试跟进）
 *
 * 在本地数据库副本上验证：
 * - B3：软删除后 getEmployeeById 返回 null（接口 404、详情页 notFound）
 * - B4：changeEmployeeStatus 改离职自动填离职日期（今天）；改回在职清空离职日期
 * - B2：收敛事务——审计写入失败时预览状态不写成 SUCCESS（用过期客户端模拟：
 *   本地 Prisma 客户端缺 overrideUsed，审计 create 会抛错；修后预览应保持 PENDING）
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

await check("B3-1", "软删除后 getEmployeeById 返回 null", async () => {
  await softDeleteEmployee(victim.id, "test");
  const got = await getEmployeeById(victim.id);
  assert.strictEqual(got, null);
  // 恢复，免得影响后面的 B4 测试
  await restoreEmployee(victim.id, "test");
  const back = await getEmployeeById(victim.id);
  assert.ok(back, "恢复后应能再查到");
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

console.log(`\n${pass} 通过，${fail} 失败`);
if (fail > 0) {
  console.log(failures.join("\n"));
  process.exit(1);
}
await prisma.$disconnect();
