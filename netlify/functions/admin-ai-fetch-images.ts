import { handleAdminAiFetchImages, type NetlifyEvent } from '../shared/adminAiCore';

export const handler = async (event: NetlifyEvent) => handleAdminAiFetchImages(event);
