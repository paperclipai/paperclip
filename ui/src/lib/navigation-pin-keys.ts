export const taskPinKey = (companyId: string, id: string) => `task:${companyId}:${id}`;
export const agentChatPinKey = (companyId: string, agentId: string) => `agent-chat:${companyId}:${agentId}`;
export const projectPinKey = (project: { companyId: string; id: string }) => `project:${project.companyId}:${project.id}`;
