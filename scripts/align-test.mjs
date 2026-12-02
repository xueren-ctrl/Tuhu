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
 * 2026-12-02 复查跟进（OpenCode 复查 7cd3667，S1–S4）：
 * S1 写回按原行号（resolveWriteTargets，与 ②/③ 分支同一口径），不再按序号写；
 * S2 行号在同名桶里找不到时，全库唯一对上该行号的记录也取（改名后仍能直配）；
 * S3 补 SI-06/07/08/09，锁住写回行号、改名直配、追加行号与 split 行防串位；
 * S4 导出报告写空行数与追加数（代码侧，见 lib/excel-export-service.ts 社保分支）。
 * 另：夹具人名改用甲/乙/丙（S9，此前用的曾锐/张海祥/王威是真实员工姓名）。
 *
 * 运行：npm run test:align   （纯单元，不连数据库、不碰生产数据）
 */
import assert from "node:assert";

// 项目无 "type":"module"，tsx 把 .ts 按 CJS 解析，静态具名 import 取不到具名导出；
// 改用动态 import()（与 tenure-test.mjs / masking-test.mjs 同一可行模式）。
const { alignToOriginalOrder, resolveWriteTargets } = await import(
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
    [tpl(2, "甲"), tpl(3, "乙"), tpl(4, "丙")],
    [rec(2, "甲"), rec(3, "乙"), rec(4, "丙")],
    { matchSourceRow: true }
  );
  assert.strictEqual(aligned.length, 3);
  assert.strictEqual(aligned[0]?.sourceRowNo, 2);
  assert.strictEqual(aligned[1]?.sourceRowNo, 3);
  assert.strictEqual(aligned[2]?.sourceRowNo, 4);
});

check("SI-02", "不传 matchSourceRow 时姓名单独不取：全留空再追加（锁住旧 bug 的表现）", () => {
  const aligned = alignToOriginalOrder(
    [tpl(2, "甲"), tpl(3, "乙")],
    [rec(2, "甲"), rec(3, "乙")]
  );
  assert.strictEqual(aligned.length, 4);
  assert.strictEqual(aligned[0], null);
  assert.strictEqual(aligned[1], null);
  assert.strictEqual(aligned[2]?.sourceRowNo, 2);
  assert.strictEqual(aligned[3]?.sourceRowNo, 3);
});

check("SI-03", "源行号对不上的记录不抢别人的行，只追加到末尾", () => {
  const aligned = alignToOriginalOrder(
    [tpl(2, "甲"), tpl(3, "乙")],
    [rec(2, "甲"), rec(3, "乙"), rec(9, "新人")],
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
    [tpl(2, "甲"), tpl(3, "已删"), tpl(4, "丙")],
    [rec(2, "甲"), rec(4, "丙")],
    { matchSourceRow: true }
  );
  assert.strictEqual(aligned.length, 3);
  assert.strictEqual(aligned[0]?.sourceRowNo, 2);
  assert.strictEqual(aligned[1], null);
  assert.strictEqual(aligned[2]?.sourceRowNo, 4);
});

check("SI-06", "S1：模板中间有空行时写回仍按原行号，不按序号（2,3,5,6 不写成 2,3,4,5）", () => {
  const template = [tpl(2, "甲"), tpl(3, "乙"), tpl(5, "丙"), tpl(6, "丁")];
  const aligned = alignToOriginalOrder(
    template,
    [rec(2, "甲"), rec(3, "乙"), rec(5, "丙"), rec(6, "丁")],
    { matchSourceRow: true }
  );
  assert.strictEqual(aligned.length, 4);
  assert.strictEqual(aligned[2]?.sourceRowNo, 5);
  assert.deepStrictEqual(resolveWriteTargets(template, aligned.length, 2), [2, 3, 5, 6]);
});

check("SI-07", "S2：库记录改名后仍按行号直配（甲→甲生），不传 flag 时仍留空", () => {
  const aligned = alignToOriginalOrder([tpl(2, "甲")], [rec(2, "甲生")], {
    matchSourceRow: true,
  });
  assert.strictEqual(aligned.length, 1);
  assert.strictEqual(aligned[0]?.sourceRowNo, 2);
  assert.strictEqual(aligned[0]?.name, "甲生");
  const withoutFlag = alignToOriginalOrder([tpl(2, "甲")], [rec(2, "甲生")]);
  assert.strictEqual(withoutFlag.length, 2);
  assert.strictEqual(withoutFlag[0], null);
  assert.strictEqual(withoutFlag[1]?.sourceRowNo, 2);
});

check("SI-08", "S1：系统里新增的条目（sourceRowNo 5001+）追加到最后一行之后", () => {
  const template = [tpl(2, "甲"), tpl(3, "乙")];
  const aligned = alignToOriginalOrder(
    template,
    [rec(2, "甲"), rec(3, "乙"), rec(5001, "新人")],
    { matchSourceRow: true }
  );
  assert.strictEqual(aligned.length, 3);
  assert.strictEqual(aligned[2]?.sourceRowNo, 5001);
  assert.deepStrictEqual(resolveWriteTargets(template, aligned.length, 2), [2, 3, 4]);
});

check("SI-09", "S2：两条记录共用一个源行号（split 行）时不猜——同名取同名，无同名留空", () => {
  // 同名桶里有该行号 → 取同名那条，另一条追加到末尾（不进模板行）
  const named = alignToOriginalOrder(
    [tpl(2, "甲")],
    [rec(2, "甲"), rec(2, "乙")],
    { matchSourceRow: true }
  );
  assert.strictEqual(named.length, 2);
  assert.strictEqual(named[0]?.name, "甲");
  assert.strictEqual(named[1]?.name, "乙");
  // 桶里没有该名、行号又不唯一 → 留空，两条都不抢
  const unnamed = alignToOriginalOrder(
    [tpl(2, "丙")],
    [rec(2, "甲"), rec(2, "乙")],
    { matchSourceRow: true }
  );
  assert.strictEqual(unnamed.length, 3);
  assert.strictEqual(unnamed[0], null);
});

check("SI-10", "M1：行号对上的记录名字仍在模板里（行号错位/孪生）时不取，宁可两行都空", () => {
  // 模板第 2 行写甲、第 3 行写乙；库里 sourceRowNo 2 的记录却叫乙（行号已错位）
  // ——若按行号硬取，乙会被写进甲的行、整块顺着错位；M1 要求两行都留空
  const aligned = alignToOriginalOrder(
    [tpl(2, "甲"), tpl(3, "乙")],
    [rec(2, "乙")],
    { matchSourceRow: true }
  );
  assert.strictEqual(aligned.length, 3);
  assert.strictEqual(aligned[0], null);
  assert.strictEqual(aligned[1], null);
  assert.strictEqual(aligned[2]?.sourceRowNo, 2);
  assert.strictEqual(aligned[2]?.name, "乙");
});

console.log(`\n${pass} 通过，${fail} 失败`);
if (fail > 0) {
  console.log(failures.join("\n"));
  process.exit(1);
}
