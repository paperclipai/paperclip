import { z } from "zod";
import type { ToolConnection } from "./types/tool-access.js";


export const createWorkloadGrantConnectionSchema = z.object({
  link: z.string().trim().url("Enter the server's full address, starting with https://").max(4096),
  name: z.string().trim().min(1).max(160).optional(),
  authorizationServer: z.string().trim().url("Enter the authorization server's full address, starting with https://").max(4096).optional(),
  applicationId: z.string().uuid().optional(),
}).strict();
export type CreateWorkloadGrantConnection = z.infer<typeof createWorkloadGrantConnectionSchema>;

export interface WorkloadGrantStatus {
  connectionId: string;
  issuer: string;
  jwksUri: string;
  discoveryUrl: string;
  issuerChanged: boolean;
  grantAdvertised: boolean;
  authorizationServerIssuer: string;
  tokenEndpoint: string;
  resource: string;
  agentSubjectPrefix: string;
  connectionSubject: string;
}

export interface WorkloadGrantSetupResult {
  connectionId: string;
  connection: ToolConnection;
  workloadGrant: WorkloadGrantStatus;
}
