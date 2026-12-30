import type { CostByUserReport } from "@paperclipai/shared";
import { CostAmount } from "./CostAmount";
import { Identity } from "./Identity";
import { DataTable, type DataTableColumn } from "./ui/data-table";
import { Card, CardContent, CardHeader, CardTitle } from "./ui/card";
import { formatTokens } from "../lib/utils";

type CostByUserRow = CostByUserReport["rows"][number];

const columns: DataTableColumn<CostByUserRow>[] = [
  {
    id: "user",
    header: "User",
    rowHeader: true,
    defaultWidth: 220,
    value: (row) => (row.userId ? row.userName ?? "Unknown user" : "Unattributed"),
    cell: (row) => (row.userId ? <Identity name={row.userName ?? "Unknown user"} avatarUrl={row.userImage} /> : "Unattributed"),
  },
  {
    id: "runs",
    header: "Runs",
    align: "right",
    value: (row) => row.runCount,
    cell: (row) => row.runCount.toLocaleString(),
  },
  {
    id: "input",
    header: "Input",
    align: "right",
    value: (row) => row.inputTokens + row.cachedInputTokens,
    cell: (row) => (
      <>
        {formatTokens(row.inputTokens + row.cachedInputTokens)}
        {row.cachedInputTokens > 0 && <div className="whitespace-nowrap text-xs text-muted-foreground">{formatTokens(row.cachedInputTokens)} cached</div>}
      </>
    ),
  },
  {
    id: "output",
    header: "Output",
    align: "right",
    value: (row) => row.outputTokens,
    cell: (row) => formatTokens(row.outputTokens),
  },
  {
    id: "cost",
    header: "Cost",
    align: "right",
    value: (row) => row.costCents,
    exportValue: (row) => (row.costCents / 100).toFixed(2),
    searchValue: (row) => `${(row.costCents / 100).toFixed(2)}`,
    cell: (row) => (
      <>
        <CostAmount costCents={row.costCents} eventCount={row.eventCount} estimatedEventCount={row.estimatedEventCount} unpricedEventCount={row.unpricedEventCount} />
        {row.unpricedEventCount > 0 && <div className="whitespace-nowrap text-xs text-muted-foreground">{row.unpricedEventCount} unpriced {row.unpricedEventCount === 1 ? "charge" : "charges"}</div>}
      </>
    ),
  },
];

export function CostByUserTable({ report }: { report: CostByUserReport }) {
  return (
    <Card className="min-w-0 max-w-full gap-3 py-4">
      <CardHeader className="gap-0 px-5">
        <CardTitle className="text-base">By user</CardTitle>
      </CardHeader>
      <CardContent className="min-w-0 px-5">
        <DataTable
          tableId="costs-by-user"
          label="Costs by user"
          columns={columns}
          rows={report.rows}
          getRowKey={(row) => row.userId ?? "unattributed"}
          emptyMessage="No user-attributed costs yet."
        />
        {report.rows.some(row => row.userId === null) && (
          <p className="mt-3 text-xs text-muted-foreground">Unattributed costs have no recorded user in this organization.</p>
        )}
      </CardContent>
    </Card>
  );
}
