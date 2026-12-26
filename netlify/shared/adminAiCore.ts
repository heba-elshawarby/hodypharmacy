import { GoogleGenAI } from '@google/genai';
import crypto from 'crypto';
import { OLD_SUPABASE_URL, OLD_SUPABASE_KEY } from '../../src/constants/api';

const CORS_HEADERS: Record<string, string> = {
  'Content-Type': 'application/json; charset=utf-8',
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Origin, X-Requested-With, Content-Type, Accept, X-Admin-Role'
};

export interface NetlifyEvent {
  httpMethod?: string;
  headers?: Record<string, string | undefined>;
  body?: string | null;
  isBase64Encoded?: boolean;
}

export interface NetlifyResponse {
  statusCode: number;
  headers: Record<string, string>;
  body: string;
}

function jsonResponse(statusCode: number, data: any): NetlifyResponse {
  return {
    statusCode,
    headers: CORS_HEADERS,
    body: JSON.stringify(data)
  };
}

function getHeader(event: NetlifyEvent, name: string): string {
  const headers = event.headers || {};
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target && v != null) return String(v);
  }
  return '';
}

function parseJsonBody(event: NetlifyEvent): any {
  if (!event.body) return {};
  const raw = event.isBase64Encoded
    ? Buffer.from(event.body, 'base64').toString('utf8')
    : event.body;
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

function requireOwner(event: NetlifyEvent): NetlifyResponse | null {
  const role = getHeader(event, 'x-admin-role').trim().toLowerCase();
  if (role !== 'owner') {
    return jsonResponse(403, {
      success: false,
      error: 'هذا القسم مخصص لصاحب الصيدلية (المدير) فقط.'
    });
  }
  return null;
}

function getAIClient() {
  const key = process.env.GEMINI_API_KEY;
  if (!key) return null;
  return new GoogleGenAI({
    apiKey: key,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build'
      }
    }
  });
}

const modelCooldownUntil = new Map<string, number>();

function isModelRateLimited(model: string): boolean {
  const until = modelCooldownUntil.get(model);
  if (!until) return false;
  if (Date.now() >= until) {
    modelCooldownUntil.delete(model);
    return false;
  }
  return true;
}

function markModelRateLimited(model: string, errMsg: string) {
  const isDailyLimit = /per day|daily|20 requests/i.test(errMsg);
  const cooldownMs = isDailyLimit ? 60 * 60 * 1000 : 60 * 1000;
  modelCooldownUntil.set(model, Date.now() + cooldownMs);
}

const ALLOWED_AI_ACTIONS = new Set([
  'add',
  'update_price',
  'update_qty',
  'update_image',
  'update'
]);

const FORBIDDEN_KEYWORD_RE =
  /(?:حذف|احذف|امسح|مسح|ازالة|ازل|إزالة|إزل|تصفير المخزون|delete\s|remove\s|drop\s|truncate\s|اعدادات|إعدادات|كلمة\s*المرور|باسورد|شعار\s*الموقع|تغيير\s*الشعار|settings|password)/i;

interface ServerAiLog {
  id: string;
  timestamp: string;
  action: string;
  productName: string;
  itemKey?: string;
  summary: string;
  changes?: Record<string, { before: any; after: any }>;
  status: 'success' | 'duplicate' | 'blocked' | 'error';
  commandText?: string;
}

const recentLogs: ServerAiLog[] = [];

function pushLog(entry: Omit<ServerAiLog, 'id' | 'timestamp'>): ServerAiLog {
  const log: ServerAiLog = {
    id: `log_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
    timestamp: new Date().toISOString(),
    ...entry
  };
  recentLogs.unshift(log);
  if (recentLogs.length > 200) recentLogs.length = 200;
  return log;
}

function getSupabaseServerConfig() {
  const url = (process.env.SUPABASE_URL || OLD_SUPABASE_URL).replace(/\/$/, '');
  const key =
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    process.env.SUPABASE_PUBLISHABLE_KEY ||
    OLD_SUPABASE_KEY;
  return { url, key, usingServiceRole: Boolean(process.env.SUPABASE_SERVICE_ROLE_KEY) };
}

async function supabaseServerFetch(pathAndQuery: string, options: RequestInit = {}) {
  const { url, key } = getSupabaseServerConfig();
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 12000);
  try {
    const res = await fetch(`${url}${pathAndQuery}`, {
      ...options,
      signal: controller.signal,
      headers: {
        apikey: key,
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
        ...(options.headers || {})
      }
    });
    clearTimeout(timeoutId);
    const text = await res.text().catch(() => '');
    if (!res.ok) {
      throw new Error(text || `Supabase HTTP ${res.status}`);
    }
    return text ? JSON.parse(text) : null;
  } catch (err) {
    clearTimeout(timeoutId);
    throw err;
  }
}

async function fetchLiveSupabaseInventory(): Promise<any[]> {
  const rows: any[] = [];
  const PAGE_SIZE = 1000;
  for (let offset = 0; offset < 10000; offset += PAGE_SIZE) {
    const page = await supabaseServerFetch(
      `/rest/v1/pharmacy_inventory?select=item_key,code,barcode,name_ar,name_en,active,company,price,qty1,unit1,qty2,unit2,image_data_url,updated_at&order=name_ar.asc&limit=${PAGE_SIZE}&offset=${offset}`,
      { headers: { 'Cache-Control': 'no-cache' } }
    );
    if (!Array.isArray(page) || page.length === 0) break;
    rows.push(...page);
    if (page.length < PAGE_SIZE) break;
  }
  return rows;
}

function normAr(x: any): string {
  return String(x ?? '')
    .toLowerCase()
    .replace(/[\u064B-\u065F\u0670\u06D6-\u06ED]/g, '')
    .replace(/ـ/g, '')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/[ىی]/g, 'ي')
    .replace(/ک/g, 'ك')
    .replace(/ة/g, 'ه')
    .replace(/ؤ/g, 'و')
    .replace(/ئ/g, 'ي')
    .replace(/[٠-٩]/g, (ch) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(ch)))
    .replace(/\([^)]*\)|\[[^\]]*\]|\{[^}]*\}/g, ' ')
    .replace(/([0-9]+)\s*(جم|جرام|ملجم|مجم|مل|سم|mg|g|ml)/gi, '$1 $2')
    .replace(/[^a-z0-9\u0600-\u06FF]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function compactAr(x: any): string {
  return normAr(x).replace(/\s+/g, '');
}

function isValidHttpUrl(value: any): boolean {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

function parseSafeNumber(val: any): number | null {
  if (val === null || val === undefined || val === '') return null;
  const cleaned = String(val)
    .replace(/[٠-٩]/g, (ch) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(ch)))
    .replace(/,/g, '.')
    .replace(/[^0-9.-]/g, '');
  if (!cleaned) return null;
  const n = Number(cleaned);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function makeItemKey(name: string): string {
  const ascii = String(name || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 24);
  const rand = crypto.randomBytes(3).toString('hex');
  return `ai_${ascii || 'item'}_${Date.now().toString(36)}_${rand}`;
}

function summarizeRow(row: any) {
  if (!row) return null;
  return {
    item_key: String(row.item_key),
    name_ar: String(row.name_ar || row.name_en || ''),
    name_en: row.name_en || null,
    code: row.code || null,
    barcode: row.barcode || null,
    active: row.active || null,
    company: row.company || null,
    price: Number(row.price) || 0,
    qty1: Number(row.qty1) || 0,
    unit1: String(row.unit1 || 'علبة'),
    qty2: Number(row.qty2) || 0,
    unit2: String(row.unit2 || 'شريط'),
    image_data_url: row.image_data_url || null
  };
}

function findMatchingInventoryRow(
  rows: any[],
  query: { itemKey?: string; name?: string; nameEn?: string; barcode?: string; code?: string }
): { exact: any | null; reason: string; suggestions: any[] } {
  const targetKey = String(query.itemKey || '').trim();
  if (targetKey) {
    const byKey = rows.find((r) => String(r.item_key) === targetKey);
    if (byKey) return { exact: byKey, reason: 'item_key', suggestions: [] };
  }

  const targetBarcode = String(query.barcode || '').trim();
  if (targetBarcode.length >= 5 && !/^0+$/.test(targetBarcode)) {
    const byBarcode = rows.find((r) => String(r.barcode || '').trim() === targetBarcode);
    if (byBarcode) return { exact: byBarcode, reason: 'تطابق الباركود', suggestions: [] };
  }

  const targetCode = String(query.code || '').trim();
  if (targetCode.length >= 2 && targetCode !== '0' && targetCode !== '-') {
    const byCode = rows.find((r) => String(r.code || '').trim() === targetCode);
    if (byCode) return { exact: byCode, reason: 'تطابق كود الصنف', suggestions: [] };
  }

  const qNorms = [normAr(query.name), normAr(query.nameEn)].filter((s) => s.length >= 2);
  const qCompacts = qNorms.map((s) => s.replace(/\s+/g, ''));
  if (qNorms.length === 0) return { exact: null, reason: '', suggestions: [] };

  for (const r of rows) {
    const rNorms = [normAr(r.name_ar), normAr(r.name_en)].filter(Boolean);
    const rCompacts = rNorms.map((s) => s.replace(/\s+/g, ''));
    if (
      qNorms.some((qn) => rNorms.includes(qn)) ||
      qCompacts.some((qc) => qc.length >= 3 && rCompacts.includes(qc))
    ) {
      return { exact: r, reason: 'تطابق الاسم', suggestions: [] };
    }
  }

  const qTokens = qNorms.join(' ').split(' ').filter((t) => t.length >= 2);
  const scored: Array<{ row: any; score: number }> = [];
  for (const r of rows) {
    const hayNorm = `${normAr(r.name_ar)} ${normAr(r.name_en)}`.trim();
    const hayCompact = hayNorm.replace(/\s+/g, '');
    if (!hayNorm) continue;
    let score = 0;
    for (const qc of qCompacts) {
      if (qc.length >= 4 && hayCompact.includes(qc)) score += 60;
      else if (hayCompact.length >= 4 && qc.includes(hayCompact)) score += 40;
    }
    if (qTokens.length > 0) {
      let matchedTokens = 0;
      for (const t of qTokens) {
        if (hayNorm.includes(t)) matchedTokens++;
      }
      score += Math.round((matchedTokens / qTokens.length) * 50);
    }
    if (score >= 35) scored.push({ row: r, score });
  }
  scored.sort((a, b) => b.score - a.score);
  return { exact: null, reason: '', suggestions: scored.slice(0, 4).map((s) => s.row) };
}

function enrichAiOperations(rawOps: any[], liveRows: any[], commandRaw: string, blockedActions: string[]) {
  const enrichedOperations: any[] = [];
  const seenAddNames = new Set<string>();

  for (let idx = 0; idx < rawOps.length; idx++) {
    const op = rawOps[idx];
    const actionRaw = String(op?.action || '').trim().toLowerCase();

    if (!ALLOWED_AI_ACTIONS.has(actionRaw)) {
      const msg = `تم رفض عملية غير مسموحة (${actionRaw || 'unknown'}) للصنف "${op?.name_ar || '—'}".`;
      blockedActions.push(msg);
      pushLog({
        action: actionRaw || 'forbidden',
        productName: String(op?.name_ar || '—'),
        summary: msg,
        status: 'blocked',
        commandText: commandRaw.slice(0, 200)
      });
      continue;
    }

    const nameAr = String(op.name_ar || op.name_en || '').trim();
    if (!nameAr) continue;

    const nameEn = op.name_en ? String(op.name_en).trim() : null;
    const price = parseSafeNumber(op.price);
    const qty1Num = parseSafeNumber(op.qty1);
    const qty1 = qty1Num !== null ? Math.round(qty1Num) : null;
    const qty2Num = parseSafeNumber(op.qty2);
    const qty2 = qty2Num !== null ? Math.round(qty2Num) : null;
    const unit1 = String(op.unit1 || 'علبة').trim() || 'علبة';
    const unit2 = op.unit2 ? String(op.unit2).trim() : 'شريط';
    const rawImg = typeof op.image_url === 'string' ? op.image_url.trim() : '';
    const validImg = rawImg ? (isValidHttpUrl(rawImg) ? rawImg : null) : null;
    const invalidImgWarning = rawImg && !validImg ? 'رابط الصورة غير صالح (يجب أن يبدأ بـ http:// أو https://).' : '';

    const match = findMatchingInventoryRow(liveRows, {
      itemKey: op.item_key,
      name: nameAr,
      nameEn: nameEn || undefined,
      barcode: op.barcode,
      code: op.code
    });

    const opId = `op_${Date.now()}_${idx}`;

    if (actionRaw === 'add') {
      const dedupKey = normAr(nameAr) || compactAr(nameAr);
      const dupInBatch = Boolean(dedupKey && seenAddNames.has(dedupKey));
      if (dedupKey) seenAddNames.add(dedupKey);

      if (match.exact) {
        enrichedOperations.push({
          id: opId,
          action: 'add',
          name_ar: nameAr,
          name_en: nameEn,
          price,
          qty1,
          unit1,
          qty2,
          unit2,
          image_url: validImg,
          active: op.active ? String(op.active).trim() : null,
          company: op.company ? String(op.company).trim() : null,
          barcode: op.barcode ? String(op.barcode).trim() : null,
          code: op.code ? String(op.code).trim() : null,
          note: op.note ? String(op.note).trim() : '',
          status: 'duplicate',
          warning: `هذا المنتج موجود بالفعل في قاعدة البيانات (${match.reason}: "${match.exact.name_ar}").`,
          matchedProduct: summarizeRow(match.exact),
          suggestions: [],
          selected: false
        });
      } else if (dupInBatch) {
        enrichedOperations.push({
          id: opId,
          action: 'add',
          name_ar: nameAr,
          name_en: nameEn,
          price,
          qty1,
          unit1,
          qty2,
          unit2,
          image_url: validImg,
          active: op.active ? String(op.active).trim() : null,
          company: op.company ? String(op.company).trim() : null,
          barcode: op.barcode ? String(op.barcode).trim() : null,
          code: op.code ? String(op.code).trim() : null,
          note: op.note ? String(op.note).trim() : '',
          status: 'duplicate',
          warning: 'هذا المنتج مكرر داخل نفس الطلب — سيتم تخطي التكرار.',
          matchedProduct: null,
          suggestions: [],
          selected: false
        });
      } else {
        enrichedOperations.push({
          id: opId,
          action: 'add',
          name_ar: nameAr,
          name_en: nameEn,
          price: price ?? 0,
          qty1: qty1 ?? 0,
          unit1,
          qty2: qty2 ?? 0,
          unit2,
          image_url: validImg,
          active: op.active ? String(op.active).trim() : null,
          company: op.company ? String(op.company).trim() : null,
          barcode: op.barcode ? String(op.barcode).trim() : null,
          code: op.code ? String(op.code).trim() : null,
          note: op.note ? String(op.note).trim() : '',
          status: 'ready',
          warning: invalidImgWarning || undefined,
          matchedProduct: null,
          suggestions: match.suggestions.map(summarizeRow),
          selected: true
        });
      }
    } else {
      const chosenRow = match.exact || (match.suggestions.length === 1 ? match.suggestions[0] : null);
      if (chosenRow) {
        enrichedOperations.push({
          id: opId,
          action: actionRaw,
          item_key: String(chosenRow.item_key),
          name_ar: String(chosenRow.name_ar || nameAr),
          name_en: nameEn || chosenRow.name_en || null,
          price,
          qty1,
          unit1: op.unit1 ? String(op.unit1).trim() : String(chosenRow.unit1 || 'علبة'),
          qty2,
          unit2: op.unit2 ? String(op.unit2).trim() : String(chosenRow.unit2 || 'شريط'),
          image_url: validImg,
          active: op.active ? String(op.active).trim() : null,
          company: op.company ? String(op.company).trim() : null,
          barcode: op.barcode ? String(op.barcode).trim() : null,
          code: op.code ? String(op.code).trim() : null,
          note: op.note ? String(op.note).trim() : '',
          status: invalidImgWarning && actionRaw === 'update_image' ? 'error' : 'ready',
          warning: invalidImgWarning || undefined,
          matchedProduct: summarizeRow(chosenRow),
          suggestions: [],
          selected: !(invalidImgWarning && actionRaw === 'update_image')
        });
      } else {
        enrichedOperations.push({
          id: opId,
          action: actionRaw,
          name_ar: nameAr,
          name_en: nameEn,
          price,
          qty1,
          unit1,
          qty2,
          unit2,
          image_url: validImg,
          active: op.active ? String(op.active).trim() : null,
          company: op.company ? String(op.company).trim() : null,
          barcode: op.barcode ? String(op.barcode).trim() : null,
          code: op.code ? String(op.code).trim() : null,
          note: op.note ? String(op.note).trim() : '',
          status: 'not_found',
          warning:
            match.suggestions.length > 0
              ? 'تم العثور على أكثر من صنف مشابه — اختر الصنف المقصود.'
              : `لم يُعثر على منتج مطابق لـ "${nameAr}" في قاعدة البيانات.`,
          matchedProduct: null,
          suggestions: match.suggestions.map(summarizeRow),
          selected: false
        });
      }
    }
  }

  return enrichedOperations;
}

async function runOperationsOnSupabase(ops: any[], liveRows: any[], commandText: string) {
  const results: any[] = [];
  const savedRows: any[] = [];
  const createdLogs: ServerAiLog[] = [];

  for (const op of ops) {
    const action = String(op?.action || '').trim().toLowerCase();
    const productName = String(op?.name_ar || op?.name_en || '').trim();

    if (!ALLOWED_AI_ACTIONS.has(action)) {
      const msg = `تم حظر عملية غير مسموحة (${action || 'غير محددة'}).`;
      const log = pushLog({ action: action || 'forbidden', productName: productName || '—', summary: msg, status: 'blocked', commandText });
      createdLogs.push(log);
      results.push({ id: op?.id, status: 'blocked', message: msg });
      continue;
    }

    if (!productName) {
      results.push({ id: op?.id, status: 'error', message: 'اسم المنتج مطلوب.' });
      continue;
    }

    const rawImg = typeof op?.image_url === 'string' ? op.image_url.trim() : '';
    if (rawImg && !isValidHttpUrl(rawImg)) {
      const msg = `رابط الصورة غير صالح للصنف "${productName}".`;
      const log = pushLog({ action, productName, summary: msg, status: 'error', commandText });
      createdLogs.push(log);
      results.push({ id: op?.id, status: 'error', message: msg });
      continue;
    }

    if (action === 'add') {
      const dup = findMatchingInventoryRow(liveRows, {
        name: productName,
        nameEn: op?.name_en,
        barcode: op?.barcode,
        code: op?.code
      });

      if (dup.exact) {
        const msg = `تم منع التكرار: "${productName}" موجود بالفعل ("${dup.exact.name_ar}").`;
        const log = pushLog({ action: 'add', productName, itemKey: String(dup.exact.item_key), summary: msg, status: 'duplicate', commandText });
        createdLogs.push(log);
        results.push({ id: op?.id, status: 'duplicate', message: msg, existingItem: summarizeRow(dup.exact) });
        continue;
      }

      const price = parseSafeNumber(op?.price) ?? 0;
      const qty1 = Math.round(parseSafeNumber(op?.qty1) ?? 0);
      const qty2 = Math.round(parseSafeNumber(op?.qty2) ?? 0);
      const itemKey = makeItemKey(op?.name_en || productName);

      const insertPayload = {
        item_key: itemKey,
        code: op?.code ? String(op.code).trim() : null,
        barcode: op?.barcode ? String(op.barcode).trim() : null,
        name_ar: productName,
        name_en: op?.name_en ? String(op.name_en).trim() : null,
        active: op?.active ? String(op.active).trim() : null,
        company: op?.company ? String(op.company).trim() : null,
        price,
        qty1,
        unit1: String(op?.unit1 || 'علبة').trim() || 'علبة',
        qty2,
        unit2: op?.unit2 ? String(op.unit2).trim() : 'شريط',
        image_data_url: rawImg || null
      };

      try {
        const inserted = await supabaseServerFetch('/rest/v1/pharmacy_inventory', {
          method: 'POST',
          headers: { Prefer: 'return=representation' },
          body: JSON.stringify(insertPayload)
        });
        const savedRow = Array.isArray(inserted) && inserted[0] ? inserted[0] : insertPayload;
        liveRows.push(savedRow);
        savedRows.push({ type: 'add', row: savedRow });

        const msg = `تمت إضافة "${productName}" بنجاح (السعر: ${price} ج.م، الكمية: ${qty1} ${insertPayload.unit1}).`;
        const log = pushLog({
          action: 'add',
          productName,
          itemKey: String(savedRow.item_key),
          summary: msg,
          changes: { price: { before: null, after: price }, qty1: { before: null, after: qty1 } },
          status: 'success',
          commandText
        });
        createdLogs.push(log);
        results.push({ id: op?.id, status: 'success', message: msg, savedRow });
      } catch (err: any) {
        const msg = `فشل حفظ "${productName}" في Supabase: ${err?.message || err}`;
        const log = pushLog({ action: 'add', productName, summary: msg, status: 'error', commandText });
        createdLogs.push(log);
        results.push({ id: op?.id, status: 'error', message: msg });
      }
    } else {
      const match = findMatchingInventoryRow(liveRows, {
        itemKey: op?.item_key,
        name: productName,
        nameEn: op?.name_en,
        barcode: op?.barcode,
        code: op?.code
      });

      if (!match.exact) {
        const msg = `تعذر العثور على المنتج "${productName}" لتحديثه.`;
        const log = pushLog({ action, productName, summary: msg, status: 'error', commandText });
        createdLogs.push(log);
        results.push({ id: op?.id, status: 'error', message: msg });
        continue;
      }

      const existing = match.exact;
      const patch: Record<string, any> = {};
      const changes: Record<string, { before: any; after: any }> = {};

      const wantPrice = action === 'update_price' || action === 'update';
      const wantQty = action === 'update_qty' || action === 'update';
      const wantImg = action === 'update_image' || action === 'update';

      if (wantPrice && op?.price !== null && op?.price !== undefined && op?.price !== '') {
        const newPrice = parseSafeNumber(op.price);
        if (newPrice !== null) {
          patch.price = newPrice;
          changes.price = { before: Number(existing.price) || 0, after: newPrice };
        }
      }
      if (wantQty) {
        if (op?.qty1 !== null && op?.qty1 !== undefined && op?.qty1 !== '') {
          const newQty1 = parseSafeNumber(op.qty1);
          if (newQty1 !== null) {
            const rounded = Math.round(newQty1);
            patch.qty1 = rounded;
            changes.qty1 = { before: Number(existing.qty1) || 0, after: rounded };
          }
        }
        if (op?.unit1 && String(op.unit1).trim()) patch.unit1 = String(op.unit1).trim();
        if (op?.qty2 !== null && op?.qty2 !== undefined && op?.qty2 !== '') {
          const newQty2 = parseSafeNumber(op.qty2);
          if (newQty2 !== null) {
            const rounded2 = Math.round(newQty2);
            patch.qty2 = rounded2;
            changes.qty2 = { before: Number(existing.qty2) || 0, after: rounded2 };
          }
        }
        if (op?.unit2 && String(op.unit2).trim()) patch.unit2 = String(op.unit2).trim();
      }
      if (wantImg && rawImg) {
        patch.image_data_url = rawImg;
        changes.image_data_url = { before: existing.image_data_url || null, after: rawImg };
      }
      if (action === 'update') {
        if (op?.active && String(op.active).trim()) patch.active = String(op.active).trim();
        if (op?.company && String(op.company).trim()) patch.company = String(op.company).trim();
        if (op?.name_en && String(op.name_en).trim()) patch.name_en = String(op.name_en).trim();
      }

      if (Object.keys(patch).length === 0) {
        results.push({ id: op?.id, status: 'error', message: `لا توجد حقول صالحة للتعديل على "${existing.name_ar}".` });
        continue;
      }

      try {
        const updated = await supabaseServerFetch(
          `/rest/v1/pharmacy_inventory?item_key=eq.${encodeURIComponent(String(existing.item_key))}`,
          {
            method: 'PATCH',
            headers: { Prefer: 'return=representation' },
            body: JSON.stringify(patch)
          }
        );
        const savedRow = Array.isArray(updated) && updated[0] ? updated[0] : { ...existing, ...patch };
        const idxLive = liveRows.findIndex((r) => String(r.item_key) === String(existing.item_key));
        if (idxLive >= 0) liveRows[idxLive] = savedRow;
        savedRows.push({ type: 'update', row: savedRow });

        const changeLabels: string[] = [];
        if (changes.price) changeLabels.push(`السعر: ${changes.price.before} ← ${changes.price.after} ج.م`);
        if (changes.qty1) changeLabels.push(`الكمية: ${changes.qty1.before} ← ${changes.qty1.after}`);
        if (changes.image_data_url) changeLabels.push('تم تحديث الصورة');
        const msg = `تم تحديث "${existing.name_ar}" بنجاح (${changeLabels.join(' • ')}).`;
        const log = pushLog({
          action,
          productName: String(existing.name_ar),
          itemKey: String(existing.item_key),
          summary: msg,
          changes,
          status: 'success',
          commandText
        });
        createdLogs.push(log);
        results.push({ id: op?.id, status: 'success', message: msg, savedRow });
      } catch (err: any) {
        const msg = `فشل تحديث "${existing.name_ar}" في Supabase: ${err?.message || err}`;
        const log = pushLog({ action, productName: String(existing.name_ar), itemKey: String(existing.item_key), summary: msg, status: 'error', commandText });
        createdLogs.push(log);
        results.push({ id: op?.id, status: 'error', message: msg });
      }
    }
  }

  return { results, savedRows, createdLogs };
}

export async function handleAdminAiChat(event: NetlifyEvent): Promise<NetlifyResponse> {
  if (event.httpMethod === 'OPTIONS') return jsonResponse(200, { ok: true });
  const authErr = requireOwner(event);
  if (authErr) return authErr;

  try {
    const body = parseJsonBody(event);
    const message = typeof body?.message === 'string' ? body.message.trim() : '';
    const history = Array.isArray(body?.history) ? body.history.slice(-10) : [];
    const pendingOps = Array.isArray(body?.pendingOperations) ? body.pendingOperations.slice(0, 100) : [];
    const excelRows = Array.isArray(body?.items) ? body.items.slice(0, 100) : null;
    const mode = body?.mode === 'auto' ? 'auto' : 'preview';

    if (!message && (!excelRows || excelRows.length === 0)) {
      return jsonResponse(400, { success: false, error: 'اكتب رسالة أو ارفع ملف Excel للبدء.' });
    }

    const ai = getAIClient();
    if (!ai) {
      return jsonResponse(503, {
        success: false,
        error: 'مفتاح GEMINI_API_KEY غير مضاف في إعدادات Netlify. أضفه في Site configuration → Environment variables ثم اضغط Redeploy.'
      });
    }

    const liveRows = await fetchLiveSupabaseInventory();
    const totalCount = liveRows.length;
    const inStockRows = liveRows.filter((r) => (Number(r.qty1) || 0) + (Number(r.qty2) || 0) > 0);
    const outOfStockCount = totalCount - inStockRows.length;
    const lowStockRows = liveRows.filter((r) => {
      const q = (Number(r.qty1) || 0) + (Number(r.qty2) || 0);
      return q > 0 && q <= 2;
    });
    const isCleanProductRow = (r: any): boolean => {
      const name = String(r?.name_ar || r?.name_en || '').trim();
      if (!name || name.length < 3) return false;
      if (/[!|)]/.test(name) && !/[أ-ي]/.test(name)) return false;
      const arLetters = (name.match(/[\u0600-\u06FF]/g) || []).length;
      const enWords = (name.match(/[a-zA-Z]{4,}/g) || []).length;
      return arLetters >= 3 || enWords >= 1;
    };

    const pickCleanRows = (rows: any[], limit = 8): any[] => {
      const scored = [...rows]
        .filter(isCleanProductRow)
        .sort((a, b) => {
          const aSrc = String(a.item_key || '').startsWith('source:') ? 1 : 0;
          const bSrc = String(b.item_key || '').startsWith('source:') ? 1 : 0;
          if (aSrc !== bSrc) return aSrc - bSrc;
          const aScore = (Number(a.price) > 0 ? 2 : 0) + ((Number(a.qty1) || 0) > 0 ? 1 : 0);
          const bScore = (Number(b.price) > 0 ? 2 : 0) + ((Number(b.qty1) || 0) > 0 ? 1 : 0);
          return bScore - aScore;
        });

      const seen = new Set<string>();
      const out: any[] = [];
      for (const r of scored) {
        const barcode = String(r.barcode || '').trim();
        const code = String(r.code || '').trim();
        const nameKey = normAr(r.name_ar || r.name_en);
        const dupBarcode = barcode.length >= 5 && !/^0+$/.test(barcode) && seen.has(`b:${barcode}`);
        const dupCode = code.length >= 2 && code !== '0' && seen.has(`c:${code}`);
        const dupName = nameKey.length >= 3 && seen.has(`n:${nameKey}`);
        if (dupBarcode || dupCode || dupName) continue;
        if (barcode.length >= 5 && !/^0+$/.test(barcode)) seen.add(`b:${barcode}`);
        if (code.length >= 2 && code !== '0') seen.add(`c:${code}`);
        if (nameKey.length >= 3) seen.add(`n:${nameKey}`);
        out.push(summarizeRow(r));
        if (out.length >= limit) break;
      }
      return out;
    };

    const emptyImgRows = liveRows.filter((r) => !r.image_data_url || String(r.image_data_url).trim().length < 8);
    const genericUnsplashRows = liveRows.filter((r) => String(r.image_data_url || '').includes('unsplash.com'));
    const realCustomImgRows = liveRows.filter(
      (r) =>
        r.image_data_url &&
        String(r.image_data_url).trim().length >= 8 &&
        !String(r.image_data_url).includes('unsplash.com')
    );
    const needsRealImgRows = [...emptyImgRows, ...genericUnsplashRows];
    const emptyImgCount = pickCleanRows(emptyImgRows, 5000).length;
    const genericUnsplashCount = pickCleanRows(genericUnsplashRows, 5000).length;
    const realCustomImgCount = pickCleanRows(realCustomImgRows, 5000).length;
    const missingImgRows = emptyImgRows.length > 0 ? emptyImgRows : genericUnsplashRows;

    const queryTokens = normAr(message)
      .split(' ')
      .filter(
        (t) =>
          t.length >= 2 &&
          !/^\d+$/.test(t) &&
          !['سعر', 'كمية', 'كميه', 'اضف', 'أضف', 'عدل', 'عدّل', 'غير', 'غيّر', 'صنف', 'دواء', 'منتج', 'صورة', 'رابط', 'جنيه', 'علبة', 'علبه', 'عندنا', 'هل', 'فيه', 'كام', 'ايه', 'إيه'].includes(t)
      );

    const matchedForContext: any[] = [];
    if (queryTokens.length > 0) {
      for (const r of liveRows) {
        if (matchedForContext.length >= 15) break;
        const hay = `${normAr(r.name_ar)} ${normAr(r.name_en)} ${normAr(r.active)}`.trim();
        if (queryTokens.some((t) => hay.includes(t))) {
          matchedForContext.push(summarizeRow(r));
        }
      }
    }

    const recentHistoryText = history
      .map((h: any) => `${h.role === 'user' ? 'المدير' : 'المساعد'}: ${String(h.text || '').slice(0, 400)}`)
      .join('\n');

    const pendingContextText = pendingOps.length > 0
      ? pendingOps.map((p: any) => `- [${p.action}] ${p.name_ar} | سعر: ${p.price ?? '-'} | كمية: ${p.qty1 ?? '-'} | حالة: ${p.status}`).join('\n')
      : 'لا توجد عمليات معلقة حالياً.';

    const systemInstruction = `أنت المساعد الذكي لصاحب «صيدلية د. هبه الشواربي» — تتحدث باللغة العربية الواضحة والودودة (بأسلوب عملي ومباشر يفهم العامية المصرية والفصحى).

قدراتك الفعلية داخل نظام الصيدلية:
1. الإجابة على الأسئلة والاستعلامات عن المخزون والأسعار والكميات والنواقص باستخدام الأرقام الحقيقية المرفقة من Supabase.
2. تنفيذ أوامر إدارة المنتجات: "add", "update_price", "update_qty", "update_image", "update" (سواء أمر واحد أو قائمة مكتوبة أو ملف Excel فيه أعمدة الاسم ورابط الصورة).
3. **جلب صور العلب الحقيقية تلقائياً** (intent = "fetch_real_images"): المساعد مزود بمحرك بحث تلقائي يجلب صور علب الأدوية المصرية الحقيقية من الإنترنت دفعةً تلو الأخرى ويحفظها مباشرة في Supabase (دون المساس بـ ${realCustomImgCount} صورة حقيقية محفوظة مسبقاً). استخدم intent = "fetch_real_images" **فقط** عندما يعطي المدير أمراً مباشراً لبدء جلب الصور (مثل: "جلب صور العلب"، "ضيف صور للأصناف اللي ملهاش صور"، "ابدأ البحث عن الصور"). **ممنوع منعاً باتاً** استخدامه عندما يسأل المدير سؤالاً أو يشتكي (مثل: "فين الشريط؟"، "مش ظاهر"، "مش شغال"، "ليه بيكرر؟") — في تلك الحالة اجعل intent = "chat" ورد بصراحة واختصار وأخبره أن يضغط Ctrl + F5 لتحديث المتصفح لو زر «جلب صور العلب تلقائياً» الوردي غير ظاهر أعلى المساعد.
4. **صور عامة افتراضية حسب الشكل الدوائي** (intent = "auto_assign_images"): استخدم هذا الـ intent **فقط** إذا طلب المدير صراحةً وضع صور عامة/افتراضية/مؤقتة حسب الشكل الدوائي (شراب/كريم/أقراص).
5. تأكيد أو إلغاء العمليات المعلقة عند قول المدير مثلاً «تمام نفّذ» (intent = "confirm_pending") أو «إلغاء» (intent = "cancel_pending").
6. فهم التعديلات اللاحقة بالاعتماد على سياق المحادثة السابقة.

قواعد أمان وأسلوب صارمة:
- ممنوع منعاً باتاً حذف المنتجات أو تعديل إعدادات الموقع أو كلمات المرور أو الشعار.
- ممنوع تكرار نفس الرد الآلي أو الاعتذار المبتذل؛ اقرأ رسالة المدير جيداً ورد عليها بشكل مختلف وطبيعي ومباشر.
- في وضع التنفيذ الحالي (${mode === 'auto' ? 'تنفيذ تلقائي فوري' : 'معاينة قبل الحفظ'}):
  * لو الوضع auto: نفّذ الأوامر المحددة فوراً.
  * لو الوضع preview: اعرض جدول المراجعة قبل الحفظ.
- استخدم الأرقام الحقيقية المرفقة فقط ولا تخترع بيانات أو روابط صور.`;

    const contextPayload = `إحصائيات المخزون والصور الحقيقية من Supabase الآن:
- إجمالي الصفوف: ${totalCount}
- المتوفر في المخزون: ${inStockRows.length}
- غير متوفر (كمية صفر): ${outOfStockCount}
- كمية قليلة (1-2 علبة): ${lowStockRows.length}
- أصناف بصور حقيقية مخصصة: ${realCustomImgCount} (صفوف: ${realCustomImgRows.length})
- أصناف بصورة عامة مؤقتة (unsplash): ${genericUnsplashCount} (صفوف: ${genericUnsplashRows.length})
- أصناف فارغة تماماً بدون أي رابط صورة: ${emptyImgCount} (صفوف: ${emptyImgRows.length})
- إجمالي الأصناف التي تحتاج صور علب حقيقية: ${needsRealImgRows.length} صف
${lowStockRows.length > 0 ? `أمثلة للأصناف القليلة: ${lowStockRows.slice(0, 6).map((r) => `${r.name_ar} (${r.qty1})`).join('، ')}` : ''}

${matchedForContext.length > 0 ? `أصناف مطابقة لرسالة المدير:\n${matchedForContext.slice(0, 10).map((m) => `- ${m.name_ar} | سعر: ${m.price} ج.م | كمية: ${m.qty1} ${m.unit1} | صورة: ${m.image_data_url ? (String(m.image_data_url).includes('unsplash.com') ? 'صورة عامة مؤقتة' : 'مخصصة حقيقية') : 'فارغة'}`).join('\n')}` : ''}

العمليات المعلقة حالياً:
${pendingContextText}

${recentHistoryText ? `سياق آخر رسائل المحادثة:\n${recentHistoryText}\n` : ''}
${excelRows && excelRows.length > 0 ? `ملف Excel مرفق (${excelRows.length} صف):\n${JSON.stringify(excelRows, null, 2)}\n` : ''}
رسالة المدير الجديدة:
${message || 'استورد هذه القائمة من ملف Excel'}`;

    const allModels = ['gemini-3.5-flash-lite', 'gemini-4-hydrogen'];
    const availableModels = allModels.filter((m) => !isModelRateLimited(m));
    const modelsToTry = availableModels.length > 0 ? availableModels : allModels;

    let parsed: any = null;
    let lastErr = '';
    let hitRateLimit = false;

    for (const model of modelsToTry) {
      try {
        const interaction = await ai.interactions.create({
          model,
          system_instruction: systemInstruction,
          input: contextPayload,
          store: false,
          ...(model === 'gemini-4-hydrogen'
            ? { generation_config: { thinking_level: 'low' as const } }
            : {}),
          response_format: {
            type: 'text',
            mime_type: 'application/json',
            schema: {
              type: 'object',
              properties: {
                reply: { type: 'string' },
                intent: { type: 'string' },
                filterMode: { type: 'string' },
                blockedActions: { type: 'array', items: { type: 'string' } },
                operations: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      action: { type: 'string' },
                      name_ar: { type: 'string' },
                      name_en: { type: 'string' },
                      price: { type: 'number' },
                      qty1: { type: 'integer' },
                      unit1: { type: 'string' },
                      qty2: { type: 'integer' },
                      unit2: { type: 'string' },
                      image_url: { type: 'string' },
                      active: { type: 'string' },
                      company: { type: 'string' },
                      barcode: { type: 'string' },
                      code: { type: 'string' },
                      note: { type: 'string' }
                    },
                    required: ['action', 'name_ar']
                  }
                }
              },
              required: ['reply', 'intent', 'operations', 'blockedActions']
            }
          }
        });

        const rawText = interaction.output_text?.trim() || '{}';
        const candidate = JSON.parse(rawText);
        if (candidate && typeof candidate.reply === 'string') {
          parsed = candidate;
          break;
        }
      } catch (err: any) {
        lastErr = err?.message || String(err);
        if (/429|RESOURCE_EXHAUSTED|rate limit|quota/i.test(lastErr)) {
          hitRateLimit = true;
          markModelRateLimited(model, lastErr);
        }
      }
    }

    if (!parsed) {
      return jsonResponse(hitRateLimit ? 429 : 502, {
        success: false,
        error: hitRateLimit
          ? 'تم استهلاك الحد المسموح لطلبات Gemini حالياً. يرجى المحاولة بعد قليل.'
          : lastErr || 'تعذر الاتصال بالمساعد الذكي.'
      });
    }

    const blockedActions: string[] = Array.isArray(parsed.blockedActions)
      ? parsed.blockedActions.map((b: any) => String(b).trim()).filter(Boolean)
      : [];

    if (
      message &&
      FORBIDDEN_KEYWORD_RE.test(message) &&
      blockedActions.length === 0 &&
      (!parsed.operations || parsed.operations.length === 0)
    ) {
      if (/(?:حذف|احذف|امسح|مسح|delete|remove|اعدادات|إعدادات|كلمة\s*المرور|باسورد|settings|password)/i.test(message)) {
        blockedActions.push('غير مسموح للمساعد الذكي بحذف المنتجات أو تعديل إعدادات الموقع أو كلمات المرور.');
      }
    }

    const newBlockedLogs: ServerAiLog[] = [];
    for (const reason of blockedActions) {
      newBlockedLogs.push(
        pushLog({ action: 'blocked', productName: '—', summary: reason, status: 'blocked', commandText: message.slice(0, 200) })
      );
    }

    const intent = String(parsed.intent || 'chat').trim();
    let filterMode = String(parsed.filterMode || 'none').trim();
    const isExplicitGenericAutoImg =
      intent === 'auto_assign_images' &&
      !/(?:صح|حقيقي|حقيقية|فعلي|علب|لازم|متخلف|عبط|زعل|مش قادر|تبدل)/i.test(message);

    if (isExplicitGenericAutoImg) filterMode = 'missing_image';

    let queryProducts: any[] = [];
    if (filterMode === 'low_stock') {
      queryProducts = pickCleanRows(lowStockRows, 8);
    } else if (filterMode === 'out_of_stock') {
      queryProducts = pickCleanRows(
        liveRows.filter((r) => (Number(r.qty1) || 0) + (Number(r.qty2) || 0) <= 0),
        8
      );
    } else if (filterMode === 'missing_image') {
      queryProducts = pickCleanRows(missingImgRows, 8);
    } else if (intent === 'query' || filterMode === 'search') {
      queryProducts = matchedForContext.slice(0, 8);
    }

    const isQuestionOrComplaint =
      /(?:فين|أين|اين|ليه|لماذا|مش\s*(?:ظاهر|شغال|موجود|باين|لاقي)|مافيش|مفيش|غباء|غبي|عبط|زفت|متخلف|؟|\?|وين)/i.test(message);

    if (intent === 'fetch_real_images' && !isQuestionOrComplaint) {
      return jsonResponse(200, {
        success: true,
        reply: `تمام! بدأت الآن جلب صور العلب الحقيقية تلقائياً من الإنترنت لـ ${needsRealImgRows.length} صف يحتاج صورة حقيقية (مع الحفاظ التام على ${realCustomImgRows.length} صورة محفوظة عندك وتجاهل أي نتيجة غير مطابقة للاسم). تابع شريط التقدم بالأسفل ويمكنك الإيقاف في أي لحظة.`,
        intent: 'fetch_real_images',
        filterMode: 'missing_image',
        actionHint: 'fetch_real_images',
        executed: false,
        blockedActions,
        logs: newBlockedLogs,
        matchedProducts: []
      });
    }

    if (intent === 'fetch_real_images' && isQuestionOrComplaint) {
      const safeReply =
        parsed.reply && !/بدأت الآن جلب صور/.test(parsed.reply)
          ? parsed.reply
          : 'لو زر «جلب صور العلب تلقائياً» (الزر الوردي أعلى الشات) أو شريط التقدم مش ظاهرين عندك، يبقى المتصفح لسه فاتح نسخة قديمة محفوظة في التبويب. اقفل الصفحة أو اضغط Ctrl + F5 مرة واحدة وهتظهر الأزرار الجديدة وشريط التقدم فوراً.';
      return jsonResponse(200, {
        success: true,
        reply: safeReply,
        intent: 'chat',
        filterMode: 'none',
        executed: false,
        blockedActions,
        logs: newBlockedLogs,
        matchedProducts: []
      });
    }

    if (isExplicitGenericAutoImg) {
      return jsonResponse(200, {
        success: true,
        reply: 'تمام! هعين صور عامة حسب الشكل الدوائي (أقراص/شراب/كريم...) للأصناف اللي خانة صورتها فاضية في Supabase، وبعدها تقدر تستبدل أي صنف بصورة العلبة الحقيقية من الكروت أو عبر زر «جلب صور العلب الحقيقية تلقائياً».',
        intent: 'auto_assign_images',
        filterMode: 'missing_image',
        actionHint: 'auto_assign_images',
        executed: false,
        blockedActions,
        logs: newBlockedLogs,
        matchedProducts: []
      });
    }

    if (intent === 'confirm_pending' && pendingOps.length > 0) {
      const readyPending = pendingOps.filter((p: any) => p.status === 'ready' && p.selected !== false);
      if (readyPending.length > 0) {
        const exec = await runOperationsOnSupabase(readyPending, liveRows, message);
        const okCount = exec.results.filter((r) => r.status === 'success').length;
        return jsonResponse(200, {
          success: true,
          reply: okCount > 0 ? `تم تنفيذ ${okCount} عملية بنجاح وحفظها في Supabase فوراً! ✅` : parsed.reply,
          intent: 'action',
          executed: true,
          clearPending: true,
          results: exec.results,
          savedRows: exec.savedRows,
          logs: [...exec.createdLogs, ...newBlockedLogs],
          blockedActions,
          matchedProducts: []
        });
      }
    }

    if (intent === 'cancel_pending') {
      return jsonResponse(200, {
        success: true,
        reply: parsed.reply || 'تمام، تم إلغاء العمليات المعلقة ولم يتم تغيير أي شيء.',
        intent: 'cancel_pending',
        executed: false,
        clearPending: true,
        blockedActions,
        logs: newBlockedLogs,
        matchedProducts: []
      });
    }

    const rawOps = Array.isArray(parsed.operations) ? parsed.operations : [];
    if (rawOps.length > 0) {
      const enriched = enrichAiOperations(rawOps, liveRows, message, blockedActions);
      const readyOps = enriched.filter((op) => op.status === 'ready');

      if (mode === 'auto' && readyOps.length > 0) {
        const exec = await runOperationsOnSupabase(readyOps, liveRows, message);
        const okMsgs = exec.results.filter((r) => r.status === 'success').map((r) => `✅ ${r.message}`);
        const warnMsgs = enriched.filter((o) => o.status !== 'ready').map((o) => `⚠️ ${o.name_ar}: ${o.warning || 'يحتاج مراجعة'}`);
        const errMsgs = exec.results.filter((r) => r.status !== 'success').map((r) => `⚠️ ${r.message}`);

        return jsonResponse(200, {
          success: true,
          reply: [parsed.reply, ...okMsgs, ...errMsgs, ...warnMsgs].filter(Boolean).join('\n'),
          intent: 'action',
          executed: true,
          results: exec.results,
          savedRows: exec.savedRows,
          logs: [...exec.createdLogs, ...newBlockedLogs],
          pendingOperations: enriched.filter((o) => o.status !== 'ready' && o.status !== 'duplicate'),
          blockedActions,
          matchedProducts: []
        });
      }

      return jsonResponse(200, {
        success: true,
        reply: parsed.reply,
        intent: 'action',
        executed: false,
        pendingOperations: enriched,
        blockedActions,
        logs: newBlockedLogs,
        matchedProducts: []
      });
    }

    return jsonResponse(200, {
      success: true,
      reply: parsed.reply,
      intent,
      filterMode,
      executed: false,
      blockedActions,
      logs: newBlockedLogs,
      matchedProducts: queryProducts
    });
  } catch (err: any) {
    console.error('Netlify admin-ai-chat error:', err);
    return jsonResponse(500, { success: false, error: err?.message || 'حدث خطأ في المساعد الذكي.' });
  }
}

export async function handleAdminAiParse(event: NetlifyEvent): Promise<NetlifyResponse> {
  if (event.httpMethod === 'OPTIONS') return jsonResponse(200, { ok: true });
  const authErr = requireOwner(event);
  if (authErr) return authErr;

  try {
    const body = parseJsonBody(event);
    const commandRaw = typeof body?.command === 'string' ? body.command.trim() : '';
    const excelRows = Array.isArray(body?.items) ? body.items.slice(0, 100) : null;
    if (!commandRaw && (!excelRows || excelRows.length === 0)) {
      return jsonResponse(400, { success: false, error: 'يرجى كتابة أمر أو قائمة منتجات أو رفع ملف Excel.' });
    }

    const ai = getAIClient();
    if (!ai) {
      return jsonResponse(503, {
        success: false,
        error: 'مفتاح GEMINI_API_KEY غير مضاف في إعدادات Netlify.'
      });
    }

    const liveRows = await fetchLiveSupabaseInventory();
    const systemInstruction = `أنت مساعد ذكي لإدارة مخزون «صيدلية د. هبه الشواربي». حوّل أوامر المدير إلى عمليات JSON مسموح بها فقط: add, update_price, update_qty, update_image, update. يُمنع حذف المنتجات أو تعديل الإعدادات.`;
    const input = excelRows && excelRows.length > 0
      ? `ملف Excel (${excelRows.length} صف):\n${JSON.stringify(excelRows, null, 2)}`
      : `أمر المدير:\n${commandRaw}`;

    const parseModels = ['gemini-3.5-flash-lite', 'gemini-4-hydrogen'];
    let interaction: any = null;
    let lastParseErr = '';
    for (const model of parseModels) {
      try {
        interaction = await ai.interactions.create({
          model,
          system_instruction: systemInstruction,
          input,
          store: false,
          ...(model === 'gemini-4-hydrogen'
            ? { generation_config: { thinking_level: 'low' as const } }
            : {}),
          response_format: {
            type: 'text',
            mime_type: 'application/json',
            schema: {
              type: 'object',
              properties: {
                summary: { type: 'string' },
                blockedActions: { type: 'array', items: { type: 'string' } },
                operations: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      action: { type: 'string' },
                      name_ar: { type: 'string' },
                      name_en: { type: 'string' },
                      price: { type: 'number' },
                      qty1: { type: 'integer' },
                      unit1: { type: 'string' },
                      qty2: { type: 'integer' },
                      unit2: { type: 'string' },
                      image_url: { type: 'string' },
                      active: { type: 'string' },
                      company: { type: 'string' },
                      barcode: { type: 'string' },
                      code: { type: 'string' },
                      note: { type: 'string' }
                    },
                    required: ['action', 'name_ar']
                  }
                }
              },
              required: ['summary', 'operations', 'blockedActions']
            }
          }
        });
        break;
      } catch (e: any) {
        lastParseErr = e?.message || String(e);
      }
    }
    if (!interaction) {
      return jsonResponse(502, { success: false, error: lastParseErr || 'تعذر تحليل الأمر باستخدام Gemini.' });
    }

    const parsedAi = JSON.parse(interaction.output_text?.trim() || '{}');
    const blockedActions: string[] = Array.isArray(parsedAi.blockedActions) ? parsedAi.blockedActions : [];
    const enrichedOperations = enrichAiOperations(
      Array.isArray(parsedAi.operations) ? parsedAi.operations : [],
      liveRows,
      commandRaw,
      blockedActions
    );

    return jsonResponse(200, {
      success: true,
      summary: String(parsedAi.summary || '').trim(),
      operations: enrichedOperations,
      blockedActions,
      catalogCount: liveRows.length
    });
  } catch (err: any) {
    console.error('Netlify admin-ai-parse error:', err);
    return jsonResponse(500, { success: false, error: err?.message || 'حدث خطأ أثناء تحليل الأمر.' });
  }
}

export async function handleAdminAiExecute(event: NetlifyEvent): Promise<NetlifyResponse> {
  if (event.httpMethod === 'OPTIONS') return jsonResponse(200, { ok: true });
  const authErr = requireOwner(event);
  if (authErr) return authErr;

  try {
    const body = parseJsonBody(event);
    const ops = Array.isArray(body?.operations) ? body.operations.slice(0, 100) : [];
    const commandText = typeof body?.commandText === 'string' ? body.commandText.slice(0, 300) : '';
    if (ops.length === 0) {
      return jsonResponse(400, { success: false, error: 'لا توجد عمليات معتمدة للتنفيذ.' });
    }

    const liveRows = await fetchLiveSupabaseInventory();
    const { results, savedRows, createdLogs } = await runOperationsOnSupabase(ops, liveRows, commandText);
    const { usingServiceRole } = getSupabaseServerConfig();

    return jsonResponse(200, {
      success: true,
      results,
      savedRows,
      logs: createdLogs,
      usingServiceRole
    });
  } catch (err: any) {
    console.error('Netlify admin-ai-execute error:', err);
    return jsonResponse(500, { success: false, error: err?.message || 'حدث خطأ أثناء تنفيذ العمليات.' });
  }
}

export async function handleAdminAiLogs(event: NetlifyEvent): Promise<NetlifyResponse> {
  if (event.httpMethod === 'OPTIONS') return jsonResponse(200, { ok: true });
  const authErr = requireOwner(event);
  if (authErr) return authErr;

  return jsonResponse(200, {
    success: true,
    logs: recentLogs
  });
}

const GENERIC_MED_TOKENS = new Set([
  'tab', 'tabs', 'tablet', 'tablets', 'cap', 'caps', 'capsule', 'capsules',
  'syp', 'syrup', 'susp', 'suspension', 'drop', 'drops', 'amp', 'amps', 'ampoule',
  'vial', 'inj', 'injection', 'cream', 'cr', 'oint', 'ointment', 'gel', 'lotion',
  'spray', 'spr', 'sachet', 'sachets', 'supp', 'suppository', 'soap', 'shampoo',
  'wash', 'oil', 'serum', 'powder', 'sol', 'solution', 'pack', 'box', 'bottle',
  'extra', 'plus', 'forte', 'sr', 'xr', 'er', 'mr', 'od', 'ds', 'max', 'new', 'care',
  'mg', 'gm', 'g', 'ml', 'mcg', 'iu', 'gm', 'f', 'm', 's', 'h', 'p', 'c',
  'قرص', 'اقراص', 'قراص', 'كبسول', 'كبسوله', 'كبسولات', 'شراب', 'معلق', 'نقط',
  'امبول', 'امبولات', 'فيال', 'حقن', 'حقنه', 'كريم', 'مرهم', 'جل', 'لوشن', 'بخاخ',
  'اسبراي', 'فوار', 'اكياس', 'كيس', 'لبوس', 'تحاميل', 'صابون', 'شامبو', 'غسول',
  'زيت', 'سيروم', 'بودره', 'محلول', 'علبه', 'عبوه', 'مجم', 'ملجم', 'جم', 'جرام',
  'مل', 'ملي', 'سم', 'وحدة', 'دواء', 'مصر', 'سعر', 'جديد', 'اطفال', 'كبار',
  'اكسترا', 'بلس', 'فورت', 'ماكس', 'مركز', 'سريع'
]);

const REJECT_IMAGE_TITLE_RE =
  /(?:shutterstock|istockphoto|alamy|freepik|vecteezy|dreamstime|123rf|gettyimages|vector|clipart|wallpaper|porsche|automobile|recipe|cartoon)/i;

function stripArDefinite(token: string): string {
  if (/^[\u0600-\u06FF]+$/.test(token) && token.length >= 5 && token.startsWith('ال')) {
    return token.slice(2);
  }
  return token;
}

function extractBrandTokens(nameAr: string, nameEn?: string): string[] {
  const combined: string[] = [];
  for (const raw of [nameAr, nameEn || '']) {
    const cleaned = normAr(raw);
    if (!cleaned) continue;
    const parts = cleaned.split(' ').filter((p) => {
      if (p.length < 3) return false;
      if (/^\d+$/.test(p)) return false;
      const base = stripArDefinite(p);
      if (GENERIC_MED_TOKENS.has(p) || GENERIC_MED_TOKENS.has(base)) return false;
      return true;
    });
    for (const p of parts) {
      const base = stripArDefinite(p);
      if (!combined.includes(base)) combined.push(base);
    }
  }
  return combined;
}

function isReadableMedicineName(nameAr: string, nameEn?: string): boolean {
  const sample = `${nameAr || ''} ${nameEn || ''}`.trim();
  if (sample.length < 3) return false;
  if (/[!|)]/.test(nameAr) && !/[\u0600-\u06FF]/.test(nameAr)) return false;
  const tokens = extractBrandTokens(nameAr, nameEn);
  return tokens.length > 0;
}

const COSMETIC_HINT_RE =
  /(?:dove|nivea|garnier|loreal|l'oreal|maybelline|cerave|bioderma|eucerin|laroche|la\s*roche|vichy|cetaphil|neutrogena|shampoo|conditioner|perfume|deodorant|soap|body\s*wash|hand\s*wash|lotion|serum|sunscreen|spf|lip|mascara|cream\s*(?:150|200|250|100|75|50)\s*ml|beauty|شامبو|بلسم|صابون|لوشن|برفان|عطر|مزيل|واقي|سيروم|غسول)/i;

const EGYPT_PHARMACY_DOMAIN_RE =
  /(?:egypt|eg-|chefaa|vezeeta|elezaby|taypharmacies|rosheta|seif|misr|dwaprices|dawaa|borg-pharma|russkaya-apteka|aptekavhurgade|nahdi|al-dawaa|altibbi|مصر|شفا|فيزيتا|العزبي|دواء)/i;

function cleanProductQueryBase(raw: string): string {
  return String(raw || '')
    .replace(/[\u0640]/g, '')
    .replace(/ی/g, 'ي')
    .replace(/ک/g, 'ك')
    .replace(/\([^)]*\)|\[[^\]]*\]/g, ' ')
    .replace(/^[%$#@!*+\-_/\\]+/, '')
    .replace(/\b\d+\s*(?:tab|tabs|cap|caps|supp|amp|amps|vial|sachet|sachets|قرص|اقراص|كبسول|لبوس|امبول)\b/gi, (m) => m.replace(/^\d+\s*/, ''))
    .replace(/\s+/g, ' ')
    .trim();
}

function buildSearchQueries(nameAr: string, nameEn?: string): string[] {
  const cleanEn = cleanProductQueryBase(nameEn || '');
  const cleanAr = cleanProductQueryBase(nameAr || '');
  const full = `${cleanEn} ${cleanAr}`;
  const isCosmetic = COSMETIC_HINT_RE.test(full);
  const queries: string[] = [];

  // Prefer English trade name (much cleaner than OCR Arabic in inventory tables)
  if (cleanEn && /[a-zA-Z]{3,}/.test(cleanEn)) {
    // Trim trailing pack-count numbers for broader match
    const baseEn = cleanEn.replace(/\b(\d+)\s*(?:tab|tabs|cap|caps|supp|ml|gm|g|mg)\b/gi, '$1').trim();
    if (isCosmetic) {
      queries.push(baseEn);
    } else {
      queries.push(`${baseEn} egypt`);
      if (baseEn !== cleanEn) queries.push(cleanEn);
    }
    // Also a short brand+dosage query if query is long
    const shortTokens = cleanEn.split(' ').slice(0, 3).join(' ');
    if (shortTokens && shortTokens !== cleanEn && !queries.includes(`${shortTokens} egypt`)) {
      queries.push(isCosmetic ? shortTokens : `${shortTokens} egypt`);
    }
  }

  const arLetters = (cleanAr.match(/[\u0600-\u06FF]/g) || []).length;
  if (arLetters >= 3) {
    const arQuery = isCosmetic ? cleanAr : `${cleanAr} دواء مصر`;
    if (!queries.includes(arQuery)) queries.push(arQuery);
  }

  return queries.slice(0, 3);
}

const DOSAGE_CONFLICTS: Array<{ want: RegExp; reject: RegExp }> = [
  {
    want: /(?:syrup|syp|susp|شراب|معلق)/i,
    reject: /(?:vaseline|petroleum\s*jelly|فازلين|cream|ointment|كريم|مرهم|soap|صابون|shampoo|شامبو|injection|ampoule|حقن|امبول)/i
  },
  {
    want: /(?:tab|tabs|tablet|cap|caps|capsule|اقراص|قرص|كبسول)/i,
    reject: /(?:vaseline|petroleum\s*jelly|فازلين|shampoo|شامبو|soap|صابون|lotion|لوشن)/i
  },
  {
    want: /(?:cream|oint|gel|كريم|مرهم|جل)/i,
    reject: /(?:syrup|شراب|injection|ampoule|حقن|امبول|capsule|كبسول)/i
  },
  {
    want: /(?:amp|vial|inj|امبول|فيال|حقن)/i,
    reject: /(?:vaseline|فازلين|shampoo|شامبو|soap|صابون|cream|كريم)/i
  },
  {
    want: /(?:supp|لبوس|تحاميل)/i,
    reject: /(?:syrup|شراب|shampoo|شامبو|soap|صابون)/i
  }
];

function hasDosageFormConflict(productFullName: string, resultTitle: string): boolean {
  for (const rule of DOSAGE_CONFLICTS) {
    if (rule.want.test(productFullName) && rule.reject.test(resultTitle)) {
      return true;
    }
  }
  return false;
}

function scoreImageCandidate(
  brandTokens: string[],
  resultTitle: string,
  resultUrl: string,
  productFullName: string
): number {
  if (brandTokens.length === 0) return -1;
  if (REJECT_IMAGE_TITLE_RE.test(resultTitle) || REJECT_IMAGE_TITLE_RE.test(resultUrl)) {
    return -1;
  }
  if (hasDosageFormConflict(productFullName, resultTitle)) {
    return -1;
  }
  const combined = `${resultTitle} ${decodeURIComponentSafe(resultUrl)}`;
  const allWords = new Set(normAr(combined).split(' ').map(stripArDefinite).filter(Boolean));
  const compactCombined = normAr(combined).replace(/\s+/g, '');

  let matchedBrand = false;
  let score = 0;

  // Prefer English brand token matches (cleaner than OCR Arabic)
  const enTokens = brandTokens.filter((t) => /^[a-z0-9]+$/.test(t) && t.length >= 3);
  const arTokens = brandTokens.filter((t) => !/^[a-z0-9]+$/.test(t) && t.length >= 3);

  for (const tok of enTokens) {
    if (allWords.has(tok)) {
      matchedBrand = true;
      score += 50;
    } else if (tok.length >= 5 && compactCombined.includes(tok)) {
      matchedBrand = true;
      score += 35;
    }
  }

  for (const tok of arTokens) {
    if (allWords.has(tok)) {
      matchedBrand = true;
      score += 45;
    } else if (tok.length >= 5 && compactCombined.includes(tok)) {
      matchedBrand = true;
      score += 25;
    }
  }

  if (!matchedBrand) return -1;

  // Bonus for dosage form match
  const wantSupp = /(?:supp|لبوس|تحاميل)/i.test(productFullName);
  const wantSyrup = /(?:syrup|syp|susp|شراب|معلق)/i.test(productFullName);
  const wantCream = /(?:cream|oint|gel|كريم|مرهم|جل)/i.test(productFullName);
  const wantTab = /(?:tab|tabs|tablet|cap|caps|capsule|اقراص|قرص|كبسول)/i.test(productFullName);
  if (wantSupp && /(?:supp|suppositor|свеч|لبوس)/i.test(resultTitle)) score += 30;
  if (wantSyrup && /(?:syrup|susp|sirop|شراب|معلق)/i.test(resultTitle)) score += 30;
  if (wantCream && /(?:cream|krem|oint|gel|كريم|مرهم|جل)/i.test(resultTitle)) score += 30;
  if (wantTab && /(?:tab|cap|قرص|اقراص|كبسول)/i.test(resultTitle)) score += 20;

  // Penalize cream when user specifically wants suppositories
  if (wantSupp && /(?:cream|крем|كريم|oint)/i.test(resultTitle) && !/(?:supp|suppositor|свеч|لبوس)/i.test(resultTitle)) {
    score -= 40;
  }

  // Prefer Egyptian / pharmacy sources
  if (EGYPT_PHARMACY_DOMAIN_RE.test(combined)) score += 25;

  // Prefer exact trade name match (avoid bi-alcofan outranking alcofan)
  if (enTokens[0] && new RegExp(`(?<!-)\\b${enTokens[0]}\\b`, 'i').test(resultTitle)) {
    score += 10;
  }
  if (enTokens[0] && new RegExp(`bi[-\\s]?${enTokens[0]}`, 'i').test(resultTitle) && !/bi[-\s]?/i.test(productFullName)) {
    score -= 20;
  }

  return score;
}

function decodeHtmlEntities(str: string): string {
  return str
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

function decodeURIComponentSafe(val: string): string {
  try {
    return decodeURIComponent(val);
  } catch {
    return val;
  }
}

async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs = 6500): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function searchYandexImages(
  query: string,
  brandTokens: string[],
  productFullName: string
): Promise<{ imageUrl: string; title: string; score: number } | null> {
  const res = await fetchWithTimeout(
    `https://yandex.com/images/search?text=${encodeURIComponent(query)}`,
    {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'Accept-Language': 'en-US,en;q=0.9,ar;q=0.8'
      }
    },
    6500
  );
  if (!res.ok) return null;
  const html = await res.text();
  const stateMatch = html.match(/data-state="(\{[^"]*serpList[^"]*\})"/);
  if (!stateMatch) return null;

  let parsed: any;
  try {
    parsed = JSON.parse(decodeHtmlEntities(stateMatch[1]));
  } catch {
    return null;
  }

  const entities =
    parsed?.initialState?.serpList?.items?.entities ||
    parsed?.serpList?.items?.entities ||
    {};

  let best: { imageUrl: string; title: string; score: number } | null = null;
  for (const item of Object.values(entities).slice(0, 20) as any[]) {
    const rawImg = String(item?.image || item?.thumb?.url || '').trim();
    if (!rawImg) continue;
    const thumb = rawImg.startsWith('//') ? `https:${rawImg}` : rawImg;
    if (!thumb.startsWith('https://')) continue;
    const title = String(item?.snippet?.title || item?.alt || '').trim();
    const pageUrl = String(item?.snippet?.url || item?.origUrl || '').trim();
    const score = scoreImageCandidate(brandTokens, title, pageUrl, productFullName);
    if (score < 20) continue;
    if (!best || score > best.score) {
      best = { imageUrl: thumb, title, score };
    }
  }
  return best;
}

async function searchRealMedicineBoxImage(
  nameAr: string,
  nameEn?: string
): Promise<{ imageUrl: string; title: string } | null> {
  if (!isReadableMedicineName(nameAr, nameEn)) return null;

  const brandTokens = extractBrandTokens(nameAr, nameEn);
  const productFullName = `${nameAr || ''} ${nameEn || ''}`.trim();
  const queries = buildSearchQueries(nameAr, nameEn);

  // Primary engine: Yandex Images (fast, returns real Egyptian pharmacy box photos + titles, no 403 block)
  for (const query of queries) {
    try {
      const hit = await searchYandexImages(query, brandTokens, productFullName);
      if (hit) {
        return { imageUrl: hit.imageUrl, title: hit.title };
      }
    } catch {
      // Try next query variant
    }
  }

  // Fallback engine: DuckDuckGo Images (in case Yandex skips a query)
  const uaHeaders = {
    'User-Agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    'Accept-Language': 'ar-EG,ar;q=0.9,en;q=0.8'
  };
  for (const query of queries.slice(0, 1)) {
    try {
      const pageRes = await fetchWithTimeout(
        `https://duckduckgo.com/?q=${encodeURIComponent(query)}&iax=images&ia=images`,
        { headers: uaHeaders },
        5000
      );
      if (!pageRes.ok) continue;
      const html = await pageRes.text();
      const vqd = (html.match(/vqd=(?:'|")?([0-9-]+)(?:'|")?/) || html.match(/vqd\s*[:=]\s*['"]([0-9-]+)['"]/))?.[1];
      if (!vqd) continue;
      const jsonRes = await fetchWithTimeout(
        `https://duckduckgo.com/i.js?l=wt-wt&o=json&q=${encodeURIComponent(query)}&vqd=${encodeURIComponent(vqd)}&f=,,,&p=1`,
        { headers: { ...uaHeaders, Referer: 'https://duckduckgo.com/', Accept: 'application/json' } },
        5000
      );
      if (!jsonRes.ok) continue;
      const data: any = await jsonRes.json().catch(() => null);
      const results = Array.isArray(data?.results) ? data.results.slice(0, 12) : [];
      for (const item of results) {
        const title = String(item?.title || '').trim();
        const rawUrl = String(item?.url || item?.image || '').trim();
        const thumb = String(item?.thumbnail || '').trim();
        if (!thumb || !thumb.startsWith('https://')) continue;
        if (scoreImageCandidate(brandTokens, title, rawUrl, productFullName) >= 20) {
          return { imageUrl: thumb, title };
        }
      }
    } catch {
      // Ignore fallback errors
    }
  }

  return null;
}

export async function handleAdminAiFetchImages(event: NetlifyEvent): Promise<NetlifyResponse> {
  if (event.httpMethod === 'OPTIONS') return jsonResponse(200, { ok: true });
  const authErr = requireOwner(event);
  if (authErr) return authErr;

  try {
    const body = parseJsonBody(event);
    const items = Array.isArray(body?.items) ? body.items.slice(0, 15) : [];
    const saveToSupabase = body?.saveToSupabase !== false;

    if (items.length === 0) {
      return jsonResponse(400, { success: false, error: 'لا توجد أصناف لجلب صورها.' });
    }

    const results: Array<{
      item_key: string;
      name_ar: string;
      status: 'updated' | 'not_found' | 'error';
      image_url?: string;
      title?: string;
      message?: string;
    }> = [];

    let updatedCount = 0;
    const CHUNK_SIZE = 5;

    for (let i = 0; i < items.length; i += CHUNK_SIZE) {
      const chunk = items.slice(i, i + CHUNK_SIZE);
      const chunkResults = await Promise.all(
        chunk.map(async (rawItem: any) => {
          const itemKey = String(rawItem?.item_key || '').trim();
          const nameAr = String(rawItem?.name_ar || '').trim();
          const nameEn = rawItem?.name_en ? String(rawItem.name_en).trim() : undefined;

          if (!itemKey || !nameAr) {
            return {
              item_key: itemKey,
              name_ar: nameAr,
              status: 'error' as const,
              message: 'بيانات الصنف غير مكتملة'
            };
          }

          if (!isReadableMedicineName(nameAr, nameEn)) {
            return {
              item_key: itemKey,
              name_ar: nameAr,
              status: 'not_found' as const,
              message: 'اسم غير واضح'
            };
          }

          try {
            const found = await searchRealMedicineBoxImage(nameAr, nameEn);
            if (!found) {
              return {
                item_key: itemKey,
                name_ar: nameAr,
                status: 'not_found' as const,
                message: 'لم يُعثر على صورة مطابقة بثقة'
              };
            }

            if (saveToSupabase) {
              await supabaseServerFetch(
                `/rest/v1/pharmacy_inventory?item_key=eq.${encodeURIComponent(itemKey)}`,
                {
                  method: 'PATCH',
                  headers: { Prefer: 'return=minimal' },
                  body: JSON.stringify({ image_data_url: found.imageUrl })
                }
              );
            }

            return {
              item_key: itemKey,
              name_ar: nameAr,
              status: 'updated' as const,
              image_url: found.imageUrl,
              title: found.title
            };
          } catch (err: any) {
            return {
              item_key: itemKey,
              name_ar: nameAr,
              status: 'error' as const,
              message: err?.message || 'فشل الحفظ'
            };
          }
        })
      );

      for (const r of chunkResults) {
        if (r.status === 'updated') updatedCount++;
        results.push(r);
      }
    }

    if (updatedCount > 0 && saveToSupabase) {
      pushLog({
        action: 'update_image',
        productName: `${updatedCount} صنف`,
        summary: `تم جلب وحفظ ${updatedCount} صورة علبة حقيقية تلقائياً في Supabase.`,
        status: 'success',
        commandText: 'جلب صور العلب الحقيقية تلقائياً'
      });
    }

    return jsonResponse(200, {
      success: true,
      results,
      updatedCount
    });
  } catch (err: any) {
    console.error('Netlify admin-ai-fetch-images error:', err);
    return jsonResponse(500, {
      success: false,
      error: err?.message || 'حدث خطأ أثناء جلب صور المنتجات.'
    });
  }
}
