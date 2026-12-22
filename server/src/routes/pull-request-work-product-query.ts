import { z } from "zod";

const maxIssueIds = 100;
const uuidList = z.array(z.string().uuid()).min(1).max(maxIssueIds);

export const pullRequestWorkProductsQueryError = `issueIds must contain one to ${maxIssueIds} comma-separated UUIDs`;

export const pullRequestWorkProductsQuerySchema = z.object({
  issueIds: z.string().max(maxIssueIds * 37 - 1).refine(
    (value) => uuidList.safeParse(value.split(",")).success,
    pullRequestWorkProductsQueryError,
  ),
});
