import { notFound } from "next/navigation";
import Link from "next/link";
import { loadEmployeeSheet, type SheetRowData } from "@/lib/employee-sheet-service";
import { parseSheetQuery, prepareSheetRows } from "@/lib/sheet-page-helpers";
import { EMPLOYEE_STATUS_LABEL, EMPLOYEE_STATUS_OPTIONS } from "@/lib/constants";
import { SHEET_COLUMNS, SHEET_LABEL, sheetBase, statusesForSheet, storesForSheet } from "@/lib/sheet-fields";
import SheetDataTable from "@/components/sheets/SheetDataTable";
import { Alert } from "@/components/ui";

export const dynamic = "force-dynamic";

/**
 * /sheets/[sheet] —— 员工表（由员工数据实时生成，可增删改）
 *
 * 这张表里显示谁，由**员工状态 + 门店**决定（lib/sheet-fields.ts）：
 *   已入职 → 在职 / 招聘面试登记表 / 薪资表；离职 → 离职 / 招聘面试登记表 / 薪资表；
 *   南昌3店 = 三家店的在职人员、运营部 = 运营部店的在职人员、
 *   运营部离职 = 运营部店的已离职人员（2026-12-01 改按门店筛：
 *   原来按 NC3/OPS/OPS_RESIGNED 状态筛，但数据库里从来没有这三种状态，页面一直是空的）；
 *   已面试 → 只进招聘面试登记表；候选中 → 哪都不出现；「数据库」= 全部员工。
 *
 * 因此：新增员工会立刻出现在对应表里；改状态会让他「搬家」；删除（停用）会立刻消失。
 */

export default async function EmployeeSheetPage({
  params,
  searchParams,
}: {
  params: Promise<{ sheet: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { sheet: rawSheet } = await params;
  const sheet = decodeURIComponent(rawSheet);
  if (!SHEET_COLUMNS[sheet as keyof typeof SHEET_COLUMNS]) notFound();

  const sp = await searchParams;
  const showDeleted = (Array.isArray(sp.showDeleted) ? sp.showDeleted[0] : sp.showDeleted) === "1";
  const loaded = await loadEmployeeSheet(sheet, { includeDeleted: showDeleted });
  if (!loaded) notFound();

  const label = SHEET_LABEL[sheet] ?? sheet;
  const statuses = statusesForSheet(sheet);
  const stores = storesForSheet(sheet);
  const base = sheetBase(sheet);

  const q = parseSheetQuery(sp, loaded.columns.length);
  const prepared = prepareSheetRows(loaded.rows as SheetRowData[], loaded.columns, q);

  /** 当前是否处于「已筛选」状态（有关键词，或选了某一列 + 条件） */
  const hasFilter =
    q.keyword.trim() !== "" ||
    (q.colRaw !== "" && (q.op === "empty" || q.op === "notEmpty" || q.val !== ""));

  return (
    <div className="mx-auto max-w-[1700px] space-y-3">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-[18px] font-semibold text-slate-800">{label}</h1>
          <p className="mt-0.5 text-[12.5px] text-slate-500">
            {loaded.columns.length} 个字段 ·{" "}
            {/**
             * 顶部人数必须是「当前筛选/搜索后的命中数」，不是全表人数。
             * 之前固定显示 loaded.rows.length（全表 290 人），
             * 表格虽然已经筛到 1 行，顶部却还是 290 —— 用户会以为筛选没生效。
             */}
            {hasFilter ? (
              <>
                <strong className="text-brand-700">{prepared.matchedCount}</strong>
                <span className="text-slate-400"> / {loaded.rows.length} 人（已筛选）</span>
              </>
            ) : (
              <>{loaded.rows.length} 人</>
            )}
            {base === "excel" ? (
              <span className="ml-2 text-slate-400">
                （Excel 原始名单 {loaded.origin.excel} 人，其中 {loaded.origin.linked} 人已挂上员工档案 ·
                软件新增 {loaded.origin.employee} 人）
              </span>
            ) : statuses === null ? (
              <span className="ml-2 text-slate-400">（全部员工，不受状态限制）</span>
            ) : (
              <span className="ml-2 text-slate-400">
                （包含状态：
                {statuses.map((s) => EMPLOYEE_STATUS_LABEL[s] ?? s).join(" / ")}
                {stores ? ` · 门店：${stores.join(" / ")}` : ""}）
              </span>
            )}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Link
            href="/employees/new"
            className="h-8 rounded-md bg-brand-600 px-3 text-[12.5px] leading-8 text-white hover:bg-brand-700"
          >
            ＋ 新增员工
          </Link>
          <Link
            href="/employees/status"
            className="h-8 rounded-md border border-slate-300 bg-white px-3 text-[12.5px] leading-8 text-slate-700 hover:bg-slate-50"
          >
            更改员工状态
          </Link>
          <Link
            href={`/sheets/${encodeURIComponent(sheet)}${showDeleted ? "" : "?showDeleted=1"}`}
            className="h-8 rounded-md border border-slate-300 bg-white px-3 text-[12.5px] leading-8 text-slate-600 hover:bg-slate-50"
          >
            {showDeleted ? "隐藏已停用档案" : "显示已停用档案"}
          </Link>
          <Link
            href={`/sheets/${encodeURIComponent(sheet)}`}
            className="h-8 rounded-md border border-slate-300 bg-white px-3 text-[12.5px] leading-8 text-slate-600 hover:bg-slate-50"
          >
            重置条件
          </Link>
        </div>
      </div>

      <SheetDataTable
        sheet={`emp:${sheet}`}
        columns={loaded.columns}
        rows={prepared.rows}
        reveal={q.reveal}
        hasSensitiveColumns={loaded.columns.some((c) => c.sensitive)}
        totalRows={loaded.rows.length}
        filtered={prepared.matchedCount}
        page={prepared.page}
        pageSize={prepared.pageSize}
        totalPages={prepared.totalPages}
        query={{
          q: q.keyword,
          col: q.colRaw,
          op: q.op,
          val: q.val,
          sort: q.sortRaw,
          dir: q.dir,
        }}
        rowLinkBase="/employees"
      />

      <Alert tone="info">
        <div className="space-y-1">
          {base === "excel" ? (
            <>
              <div>
                这张表<strong>以导入时的 Excel 原始名单为准</strong>（{loaded.origin.excel} 人，与你原来的表人数一致），
                后面追加的是<strong>在软件里新增的员工</strong>（当前 {loaded.origin.employee} 人）——
                历史上缺失的面试 / 薪资数据<strong>不做回补</strong>。
              </div>
              <div className="text-slate-600">
                原始名单里有 <strong>{loaded.origin.linked} 人</strong>已挂上员工档案，
                「状态」列显示的是他们<strong>现在</strong>的状态（已入职 / 离职 / 运营部 …），
                点开那一行可以直接打开档案改状态；
                其余 {loaded.origin.excel - loaded.origin.linked} 人系统在库中没有对应档案
                （多见于只来面试没入职的），状态显示「未建档」。
              </div>
              <div className="text-slate-600">
                新增员工按状态进入本表：当前状态
                {statuses?.length
                  ? `为「${statuses.map((s) => EMPLOYEE_STATUS_LABEL[s] ?? s).join(" / ")}」时会出现在这里`
                  : "为「候选中」时不出现在本表"}
                。原始名单行的「状态」列留空（Excel 里没有这个概念）。
              </div>
            </>
          ) : (
            <>
              <div>
                这张表由<strong>员工数据实时生成</strong>：点任意一行可看全部字段，并可从抽屉里打开该员工的完整档案修改资料。
                状态决定一个人出现在哪些表 —— 当前包含：{" "}
                <strong>
                  {statuses === null
                    ? "全部员工（含候选中）"
                    : statuses.map((s) => EMPLOYEE_STATUS_LABEL[s] ?? s).join(" / ")}
                </strong>
                。
              </div>
              <div className="text-slate-600">
                状态与表的对应关系：
                {EMPLOYEE_STATUS_OPTIONS.map((o) => `${o.label} → ${o.hint}`).join("；")}。
              </div>
            </>
          )}
          <div className="text-slate-600">
            「状态」列是系统加的（Excel 里没有），不需要时可在右上角「列」里把它隐藏。
            7 个「是否」字段（是否住宿舍 / 社保购买 / 劳动合同 / 社保协议 / 消防承诺书 /
            宿舍免责协议 / 入职体检）<strong>可以直接在表格里用下拉改成 是 / 否 / 留空</strong>。
            要停用（删除）某个人的档案，点开那一行 →「打开该员工的完整档案」→ 档案页有「停用档案」。
          </div>
          <div className="text-slate-600">
            敏感信息（身份证 / 银行卡 / 电话 / 地址 / 薪资）在<strong>服务端就已打码</strong>；
            要看完整值请勾选右上角「显示完整信息」。
            {showDeleted ? "（当前<strong>包含已停用档案</strong>）" : null}
          </div>
        </div>
      </Alert>
    </div>
  );
}
