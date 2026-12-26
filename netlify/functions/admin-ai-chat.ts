import { handleAdminAiChat, type NetlifyEvent } from '../shared/adminAiCore';

export const handler = async (event: NetlifyEvent) => handleAdminAiChat(event);
