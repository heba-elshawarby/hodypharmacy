import { handleAdminAiLogs, type NetlifyEvent } from '../shared/adminAiCore';

export const handler = async (event: NetlifyEvent) => handleAdminAiLogs(event);
