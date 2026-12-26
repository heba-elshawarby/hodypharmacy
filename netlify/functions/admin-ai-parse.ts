import { handleAdminAiParse, type NetlifyEvent } from '../shared/adminAiCore';

export const handler = async (event: NetlifyEvent) => handleAdminAiParse(event);
