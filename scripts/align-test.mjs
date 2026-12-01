/**
 * 导出对齐回归测试：社保总名单的行号直配（2026-12-01 修）
 *
 * 背景：11-30 姓名匹配改版后，alignToOriginalOrder 第 ④ 步“姓名单独不取，
 * 留空”。社保行没有入职日期/身份证/电话可匹配，于是 67 行模板行全留空、
 * 67 条库记录全追加到模板行之后——导出表的社保人写在 69–135 行，
 * 2–68 行全空（2026-12-01 导出实测，1306 导出亦然）。
 * 修法：社保导出传 matchSourceRow: true（社保模板 = 导入源文件，
 * 模板行号 = 条目 sourceRowNo，1:1 精确直配，与数据库表同一机制）。
 *
 * 运行：npm run test:align   （纯单元，不连数据库、不碰生产数据）
 */
import assert from "node:assert";

// 项目无 "type":"module"，tsx 把 .ts 按 CJS 解析，静态具名 import 取不到具名导出；
// 改用动态 import()（与 tenure-test.mjs / masking-test.mjs 同一可行模式）。
const { alignToOriginalOrder } = await import(
  "../lib/excel-export-service.ts"
);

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

/** 社保风格的模板行：只有行号 + 姓名，没有入职日期/身份证/电话 */
const tpl = (row, name) => ({ row, name, hireDate: "", idCard: "", phone: "" });
/** 社保风格的库记录：姓名 + sourceRowNo（导入时记的社保表行号） */
const rec = (sourceRowNo, name) => ({ sourceRowNo, name });

check("SI-01", "matchSourceRow 时模板行与记录 1:1 对齐，不追加", () => {
  const aligned = alignToOriginalOrder(
    [tpl(2, "曾锐"), tpl(3, "张海祥"), tpl(4, "王威")],
    [rec(2, "曾锐"), rec(3, "张海祥"), rec(4, "王威")],
    { matchSourceRow: true }
  );
  assert.strictEqual(aligned.length, 3);
  assert.strictEqual(aligned[0]?.sourceRowNo, 2);
  assert.strictEqual(aligned[1]?.sourceRowNo, 3);
  assert.strictEqual(aligned[2]?.sourceRowNo, 4);
});

check("SI-02", "不传 matchSourceRow 时姓名单独不取：全留空再追加（锁住旧 bug 的表现）", () => {
  const aligned = alignToOriginalOrder(
    [tpl(2, "曾锐"), tpl(3, "张海祥")],
    [rec(2, "曾锐"), rec(3, "张海祥")]
  );
  assert.strictEqual(aligned.length, 4);
  assert.strictEqual(aligned[0], null);
  assert.strictEqual(aligned[1], null);
  assert.strictEqual(aligned[2]?.sourceRowNo, 2);
  assert.strictEqual(aligned[3]?.sourceRowNo, 3);
});

check("SI-03", "源行号对不上的记录不抢别人的行，只追加到末尾", () => {
  const aligned = alignToOriginalOrder(
    [tpl(2, "曾锐"), tpl(3, "张海祥")],
    [rec(2, "曾锐"), rec(3, "张海祥"), rec(9, "新人")],
    { matchSourceRow: true }
  );
  assert.strictEqual(aligned.length, 3);
  assert.strictEqual(aligned[0]?.sourceRowNo, 2);
  assert.strictEqual(aligned[1]?.sourceRowNo, 3);
  assert.strictEqual(aligned[2]?.sourceRowNo, 9);
});

check("SI-04", "同名两行各取各的行号记录，不串位", () => {
  const aligned = alignToOriginalOrder(
    [tpl(5, "张三"), tpl(6, "张三")],
    [rec(5, "张三"), rec(6, "张三")],
    { matchSourceRow: true }
  );
  assert.strictEqual(aligned.length, 2);
  assert.strictEqual(aligned[0]?.sourceRowNo, 5);
  assert.strictEqual(aligned[1]?.sourceRowNo, 6);
});

check("SI-05", "模板行在库里没记录时留空，其他行照常对齐", () => {
  const aligned = alignToOriginalOrder(
    [tpl(2, "曾锐"), tpl(3, "已删"), tpl(4, "王威")],
    [rec(2, "曾锐"), rec(4, "王威")],
    { matchSourceRow: true }
  );
  assert.strictEqual(aligned.length, 3);
  assert.strictEqual(aligned[0]?.sourceRowNo, 2);
  assert.strictEqual(aligned[1], null);
  assert.strictEqual(aligned[2]?.sourceRowNo, 4);
});

console.log(`\n${pass} 通过，${fail} 失败`);
if (fail > 0) {
  console.log(failures.join("\n"));
  process.exit(1);
}
