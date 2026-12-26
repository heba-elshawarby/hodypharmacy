import { handleAdminAiExecute, type NetlifyEvent } from '../shared/adminAiCore';

export const handler = async (event: NetlifyEvent) => handleAdminAiExecute(event);
