import express from 'express';
import { createServer as createViteServer } from 'vite';
import path from 'path';
import { fileURLToPath } from 'url';
import { GoogleGenAI } from '@google/genai';
import crypto from 'crypto';
import { OLD_SUPABASE_URL, OLD_SUPABASE_KEY } from './src/constants/api.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 3000;

// Support base64 image uploads up to 25MB
app.use(express.json({ limit: '25mb' }));
app.use(express.urlencoded({ extended: true, limit: '25mb' }));

// CORS headers for manifest and static assets (important for PWA audit tools like PWABuilder)
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept, X-Admin-Role');
  if (req.method === 'OPTIONS') {
    return res.sendStatus(200);
  }
  next();
});

// Explicit routes for manifest files to ensure they are always served cleanly
app.get(['/manifest.webmanifest', '/manifest.json'], (_req, res) => {
  res.type('application/manifest+json; charset=utf-8');
  const manifestFile = path.resolve(__dirname, 'public', 'manifest.webmanifest');
  res.sendFile(manifestFile);
});


// Shared server-side Gemini client
function getAIClient() {
  const key = process.env.GEMINI_API_KEY;
  if (!key) return null;
  return new GoogleGenAI({
    apiKey: key,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      }
    }
  });
}

// Track temporary rate-limit cooldowns per model so exhausted models are skipped cleanly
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

// Shared helper to infer active ingredients for medications
app.post('/api/fill-active-ingredients', async (req, res) => {
  try {
    const { medicines } = req.body;
    if (!Array.isArray(medicines) || medicines.length === 0) {
      return res.status(400).json({ success: false, error: 'قائمة الأدوية مطلوبة' });
    }

    const ai = getAIClient();
    if (!ai) {
      return res.status(503).json({
        success: false,
        error: 'خدمة الذكاء الاصطناعي غير متوفرة (مفتاح API غير متوفر).'
      });
    }

    const itemsToProcess = medicines.slice(0, 100).map((m: any) => ({
      id: String(m.id || m.item_key),
      name: m.name || m.nameAr || m.name_ar || '',
      nameEn: m.nameEn || m.name_en || '',
      company: m.manufacturer || m.company || ''
    }));

    const prompt = `أنت صيدلي خبير في سوق الدواء المصري وقاعدة بيانات هيئة الدواء المصرية (EDA).
لكل صنف في القائمة التالية، حدد بدقة:
1. activeIngredient: المادة الفعالة العلمية (Active Ingredient) بالاسم العلمي الإنجليزي والعربي (مثال: "Paracetamol + Caffeine (باراسيتامول + كافيين)"). للمستحضرات والفيتامينات اذكر المكونات الرئيسية.
2. form: الشكل الصيدلاني بالإنجليزية فقط من هذه القائمة (tablet, capsule, syrup, drops, cream, injection, spray, sachet, shampoo, oil, vitamin, suppository, pack).
3. category: القسم الأنسب من هذه القائمة فقط:
   - للأدوية: syrup, antibiotic, pain, diabetes, hypertension, digestive, vitamins, cold_flu, other_meds
   - للمستحضرات: hair_shampoo, oils_serum, creams_moisturizer, cleanser_face, sunscreen_beauty, baby_care
   - لصحة الرجل: mens_vitality, mens_protection, mens_supplements
4. nameEn: الاسم التجاري بالإنجليزية إن أمكن استنتاجه (أو اتركه فارغاً لو غير واضح).
حافظ على نفس الـ id المرفق مع كل صنف دون أي تغيير.

الأدوية:
${JSON.stringify(itemsToProcess, null, 2)}`;

    let generatedResults: any[] = [];
    let lastErr = '';
    let hitRateLimit = false;
    const allModels = ['gemini-3.5-flash-lite', 'gemini-4-hydrogen'];
    const availableModels = allModels.filter((m) => !isModelRateLimited(m));
    const modelsToTry = availableModels.length > 0 ? availableModels : allModels;

    for (const model of modelsToTry) {
      try {
        const interaction = await ai.interactions.create({
          model,
          input: prompt,
          store: false,
          ...(model === 'gemini-4-hydrogen'
            ? { generation_config: { thinking_level: 'low' as const } }
            : {}),
          response_format: {
            type: 'text',
            mime_type: 'application/json',
            schema: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  id: { type: 'string', description: 'Same item id from the input list' },
                  activeIngredient: {
                    type: 'string',
                    description: 'Scientific active pharmaceutical ingredient in English and Arabic, e.g. Paracetamol (باراسيتامول)'
                  },
                  form: {
                    type: 'string',
                    description: 'Dosage form from: tablet, capsule, syrup, drops, cream, injection, spray, sachet, shampoo, oil, vitamin, suppository, pack'
                  },
                  category: {
                    type: 'string',
                    description: 'Exact category id from: syrup, antibiotic, pain, diabetes, hypertension, digestive, vitamins, cold_flu, other_meds, hair_shampoo, oils_serum, creams_moisturizer, cleanser_face, sunscreen_beauty, baby_care, mens_vitality, mens_protection, mens_supplements'
                  },
                  nameEn: { type: 'string', description: 'English brand name if known' }
                },
                required: ['id', 'activeIngredient', 'form', 'category']
              }
            }
          }
        });
        const text = interaction.output_text?.trim() || '[]';
        const parsed = JSON.parse(text);
        if (Array.isArray(parsed) && parsed.length > 0) {
          generatedResults = parsed.map((r: any) => ({
            id: String(r.id ?? ''),
            active: String(r.activeIngredient || r.active || '').trim(),
            form: String(r.form || 'tablet').trim(),
            category: String(r.category || '').trim(),
            nameEn: String(r.nameEn || '').trim()
          }));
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

    if (generatedResults.length === 0 && lastErr) {
      const status = hitRateLimit ? 429 : 502;
      return res.status(status).json({
        success: false,
        error: hitRateLimit
          ? 'تم استهلاك الحد المسموح لطلبات الذكاء الاصطناعي حالياً. يرجى الانتظار قليلاً أو ترقية مفتاح API من الإعدادات.'
          : lastErr
      });
    }

    return res.json({
      success: true,
      results: generatedResults
    });
  } catch (error: any) {
    console.error('Error filling active ingredients:', error);
    return res.status(500).json({
      success: false,
      error: error.message || 'حدث خطأ أثناء استخراج المواد الفعالة'
    });
  }
});

// API endpoint to analyze doctor prescription image
app.post('/api/analyze-prescription', async (req, res) => {
  try {
    const { image, mimeType = 'image/jpeg' } = req.body;

    if (!image) {
      return res.status(400).json({ success: false, error: 'صورة الروشتة مطلوبة' });
    }

    const ai = getAIClient();
    if (!ai) {
      return res.status(503).json({
        success: false,
        error: 'خدمة التحليل الذكي للروشتات غير مهيأة (مفتاح API غير متوفر).'
      });
    }

    // Clean base64 data prefix if present
    const cleanBase64 = image.includes('base64,')
      ? image.split('base64,')[1]
      : image;

    const prompt = `أنت صيدلي خبير ومساعد طبي محترف في صيدلية د. هبه الشواربي، متخصص في قراءة وتحليل الروشتات والوصفات الطبية بدقة متناهية حتى لو كانت مكتوبة بخط يد الطبيب باللغة الإنجليزية أو العربية، أو مطبوعة.

المطلوب:
1. اقرأ الروشتة بدقة واستخرج قائمة بجميع أسماء الأدوية المطلوبة.
2. لكل دواء استخرج:
   - name: الاسم التجاري أو العلمي للدواء بدقة (مثال: Panadol Extra, Concor 5mg, Augmentin 1g, Cataflam 50mg, Brufen, Amoclan, Flumox, C-Retard, إلخ). اكتب الاسم بالإنجليزية كما يكتبه الأطباء و/أو بالعربية إن أمكن.
   - dosage: التركيز والشكل الصيدلي إن وجد (مثل: 500mg أقراص, 1000mg فوار, شراب 120ml).
   - frequency: الجرعة وطريقة الاستخدام إن كانت واضحة بالروشتة (مثل: قرص بعد الأكل مرتين يومياً).
3. استخرج أي تعليمات هامة للمريض أو تخصص العيادة إن كان مدوناً في أعلى الروشتة.`;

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
          input: [
            {
              type: 'image',
              mime_type: mimeType,
              data: cleanBase64
            },
            {
              type: 'text',
              text: prompt
            }
          ],
          store: false,
          response_format: {
            type: 'text',
            mime_type: 'application/json',
            schema: {
              type: 'object',
              properties: {
                doctorSpecialty: { type: 'string', description: 'Doctor specialty if shown on the prescription' },
                notes: { type: 'string', description: 'General prescription notes if any' },
                medicines: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      name: { type: 'string', description: 'Brand or scientific name in English' },
                      nameAr: { type: 'string', description: 'Medicine name in Arabic if applicable' },
                      dosage: { type: 'string', description: 'Strength and dosage form' },
                      frequency: { type: 'string', description: 'Dosage frequency and instructions' }
                    },
                    required: ['name']
                  }
                }
              },
              required: ['medicines']
            }
          }
        });

        const responseText = interaction.output_text?.trim() || '{}';
        parsed = JSON.parse(responseText);
        if (parsed && Array.isArray(parsed.medicines)) {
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
      const status = hitRateLimit ? 429 : 502;
      return res.status(status).json({
        success: false,
        error: hitRateLimit
          ? 'تم استهلاك الحد المسموح للذكاء الاصطناعي حالياً. يرجى المحاولة بعد قليل أو ترقية مفتاح API.'
          : lastErr || 'لم يتمكن الذكاء الاصطناعي من معالجة صورة الروشتة بالشكل المطلوب.'
      });
    }

    return res.json({
      success: true,
      medicines: parsed.medicines || [],
      doctorSpecialty: parsed.doctorSpecialty || '',
      notes: parsed.notes || ''
    });
  } catch (error: any) {
    console.error('Error analyzing prescription:', error);
    return res.status(500).json({
      success: false,
      error: error.message || 'حدث خطأ أثناء فحص صورة الروشتة. يرجى التأكد من وضوح الصورة والمحاولة مرة أخرى.'
    });
  }
});

// -------------------------------------------------------------
// Admin AI Product Management Assistant (Gemini + Supabase)
// -------------------------------------------------------------

const ALLOWED_AI_ACTIONS = new Set([
  'add',
  'update_price',
  'update_qty',
  'update_image',
  'update'
]);

const FORBIDDEN_KEYWORD_RE = /(?:حذف|احذف|امسح|مسح|ازالة|ازل|إزالة|إزل|تصفير المخزون|delete\s|remove\s|drop\s|truncate\s|اعدادات|إعدادات|كلمة\s*المرور|باسورد|شعار\s*الموقع|تغيير\s*الشعار|settings|password)/i;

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

const serverAiLogs: ServerAiLog[] = [];

function pushServerAiLog(entry: Omit<ServerAiLog, 'id' | 'timestamp'>): ServerAiLog {
  const log: ServerAiLog = {
    id: `log_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
    timestamp: new Date().toISOString(),
    ...entry
  };
  serverAiLogs.unshift(log);
  if (serverAiLogs.length > 200) {
    serverAiLogs.length = 200;
  }
  return log;
}

function getSupabaseServerConfig() {
  const url = (process.env.SUPABASE_URL || OLD_SUPABASE_URL).replace(/\/$/, '');
  // Use Service Role Key exclusively on the server if configured; otherwise fall back to existing publishable key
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
    .replace(/ى/g, 'ي')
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

  if (qNorms.length === 0) {
    return { exact: null, reason: '', suggestions: [] };
  }

  for (const r of rows) {
    const rNorms = [normAr(r.name_ar), normAr(r.name_en)].filter(Boolean);
    const rCompacts = rNorms.map((s) => s.replace(/\s+/g, ''));
    if (qNorms.some((qn) => rNorms.includes(qn)) || qCompacts.some((qc) => qc.length >= 3 && rCompacts.includes(qc))) {
      return { exact: r, reason: 'تطابق الاسم', suggestions: [] };
    }
  }

  // Fuzzy token scoring for suggestions (and single strong match on update)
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
    if (score >= 35) {
      scored.push({ row: r, score });
    }
  }
  scored.sort((a, b) => b.score - a.score);
  return {
    exact: null,
    reason: '',
    suggestions: scored.slice(0, 4).map((s) => s.row)
  };
}

function summarizeRowForClient(row: any) {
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

function requireOwnerRole(req: express.Request, res: express.Response): boolean {
  const role = String(req.header('x-admin-role') || '').trim().toLowerCase();
  if (role !== 'owner') {
    res.status(403).json({
      success: false,
      error: 'هذا القسم مخصص لصاحب الصيدلية (المدير) فقط.'
    });
    return false;
  }
  return true;
}

// Parse natural Arabic command / list / Excel rows using Gemini API into preview operations
app.post('/api/admin-ai/parse', async (req, res) => {
  if (!requireOwnerRole(req, res)) return;

  try {
    const commandRaw = typeof req.body?.command === 'string' ? req.body.command.trim() : '';
    const excelRows = Array.isArray(req.body?.items) ? req.body.items.slice(0, 100) : null;
    const source = req.body?.source === 'excel' ? 'excel' : req.body?.source === 'list' ? 'list' : 'text';

    if (!commandRaw && (!excelRows || excelRows.length === 0)) {
      return res.status(400).json({
        success: false,
        error: 'يرجى كتابة أمر أو قائمة منتجات أو رفع ملف Excel.'
      });
    }

    const ai = getAIClient();
    if (!ai) {
      return res.status(503).json({
        success: false,
        error: 'خدمة Gemini غير مهيأة حالياً (مفتاح GEMINI_API_KEY غير متوفر على السيرفر).'
      });
    }

    // Load live inventory snapshot from Supabase for accurate matching and duplicate detection
    let liveRows: any[] = [];
    try {
      liveRows = await fetchLiveSupabaseInventory();
    } catch (err: any) {
      console.warn('Could not load live Supabase inventory during AI parse:', err?.message || err);
    }

    // Build compact candidate hints for Gemini to improve Arabic name matching without huge token load
    const sampleHints: string[] = [];
    if (commandRaw && liveRows.length > 0) {
      const tokens = normAr(commandRaw)
        .split(' ')
        .filter((t) => t.length >= 3 && !/^\d+$/.test(t));
      const matched = new Set<string>();
      for (const r of liveRows) {
        if (matched.size >= 40) break;
        const rn = `${normAr(r.name_ar)} ${normAr(r.name_en)}`;
        if (tokens.some((t) => rn.includes(t))) {
          matched.add(`${r.name_ar}${r.name_en ? ` (${r.name_en})` : ''} — سعر: ${r.price} — كمية: ${r.qty1}`);
        }
      }
      sampleHints.push(...Array.from(matched));
    }

    const systemInstruction = `أنت مساعد ذكي متخصص لإدارة مخزون منتجات «صيدلية د. هبه الشواربي» باللغة العربية.
مهمتك تحويل أوامر المدير أو قوائم المنتجات أو صفوف ملفات Excel إلى عمليات JSON منظمة للمراجعة قبل الحفظ.

القواعد الصارمة:
1. الأنواع المسموح بها فقط في الحقل action:
   - "add": لإضافة صنف جديد.
   - "update_price": لتغيير سعر منتج موجود.
   - "update_qty": لتعديل كمية منتج موجود.
   - "update_image": لإضافة أو تغيير رابط صورة منتج موجود.
   - "update": لتعديل أكثر من حقل معاً (مثل السعر والكمية أو الصورة) لمنتج موجود.
2. يُمنع منعاً باتاً إرجاع أي عملية حذف (delete/remove) أو تعديل إعدادات الموقع أو كلمات المرور أو الشعار أو الطلبات أو العملاء. إذا طلب المستخدم شيئاً من ذلك، ضعه في blockedActions مع سبب الرفض بالعربية ولا تضعه في operations.
3. بالنسبة للروابط (image_url): انسخ الرابط كما هو بدقة تامة إن وُجد (http/https فقط)، وإلا اتركه فارغاً أو null.
4. للأرقام: حوّل الأرقام العربية (٠١٢٣٤٥٦٧٨٩) إلى أرقام قياسية. إذا ذُكرت الكمية بدون وحدة استخدم unit1 = "علبة".
5. لا تخترع سعراً أو كمية غير مذكورة عند التعديل (اترك الحقل غير المطلوب تعديله null).
6. إذا كان المصدر ملف Excel أو قائمة، استخرج كل صف كعملية add (أو update إن كان هناك طلب تعديل صريح).
7. اكتب summary باللغة العربية الواضحة والمختصرة تشرح ما فهمته من الأمر.`;

    const userInputPayload = excelRows && excelRows.length > 0
      ? `المصدر: ملف Excel (${excelRows.length} صف)\nملاحظة إضافية من المدير: ${commandRaw || 'لا توجد'}\nالبيانات:\n${JSON.stringify(excelRows, null, 2)}`
      : `المصدر: ${source === 'list' ? 'قائمة منتجات مكتوبة' : 'أمر نصي'}\nأمر المدير:\n${commandRaw}\n${
          sampleHints.length > 0
            ? `\nأمثلة لأصناف قريبة موجودة حالياً في قاعدة البيانات للمساعدة في مطابقة الأسماء:\n- ${sampleHints.join('\n- ')}`
            : ''
        }`;

    const allModels = ['gemini-3.5-flash-lite', 'gemini-4-hydrogen'];
    const availableModels = allModels.filter((m) => !isModelRateLimited(m));
    const modelsToTry = availableModels.length > 0 ? availableModels : allModels;

    let parsedAi: any = null;
    let lastErr = '';
    let hitRateLimit = false;

    for (const model of modelsToTry) {
      try {
        const interaction = await ai.interactions.create({
          model,
          system_instruction: systemInstruction,
          input: userInputPayload,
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
                summary: { type: 'string', description: 'Short Arabic summary of understood operations' },
                blockedActions: {
                  type: 'array',
                  items: { type: 'string' },
                  description: 'Arabic explanations of any forbidden requests (delete, settings, passwords) that were refused'
                },
                operations: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      action: {
                        type: 'string',
                        description: 'Must be one of: add, update_price, update_qty, update_image, update'
                      },
                      name_ar: { type: 'string', description: 'Product name in Arabic or as written' },
                      name_en: { type: 'string', description: 'English name if mentioned' },
                      price: { type: 'number', description: 'Sale price in EGP if specified' },
                      qty1: { type: 'integer', description: 'Main quantity (boxes/units) if specified' },
                      unit1: { type: 'string', description: 'Main unit label, default علبة' },
                      qty2: { type: 'integer', description: 'Secondary quantity (strips) if specified' },
                      unit2: { type: 'string', description: 'Secondary unit label, default شريط' },
                      image_url: { type: 'string', description: 'Direct http/https image URL if specified' },
                      active: { type: 'string', description: 'Active ingredient if specified' },
                      company: { type: 'string', description: 'Manufacturer/company if specified' },
                      barcode: { type: 'string', description: 'Barcode if specified' },
                      code: { type: 'string', description: 'Item code if specified' },
                      note: { type: 'string', description: 'Brief Arabic note about this operation' }
                    },
                    required: ['action', 'name_ar']
                  }
                }
              },
              required: ['summary', 'operations', 'blockedActions']
            }
          }
        });

        const rawText = interaction.output_text?.trim() || '{}';
        const candidate = JSON.parse(rawText);
        if (candidate && Array.isArray(candidate.operations)) {
          parsedAi = candidate;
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

    if (!parsedAi) {
      const status = hitRateLimit ? 429 : 502;
      return res.status(status).json({
        success: false,
        error: hitRateLimit
          ? 'تم استهلاك الحد المسموح لطلبات Gemini حالياً. يرجى المحاولة بعد قليل.'
          : lastErr || 'تعذر تحليل الأمر باستخدام Gemini API.'
      });
    }

    const blockedActions: string[] = Array.isArray(parsedAi.blockedActions)
      ? parsedAi.blockedActions.map((b: any) => String(b).trim()).filter(Boolean)
      : [];

    // Extra server-side guard if command explicitly requests forbidden operations
    if (commandRaw && FORBIDDEN_KEYWORD_RE.test(commandRaw) && blockedActions.length === 0 && parsedAi.operations.length === 0) {
      blockedActions.push('غير مسموح للمساعد الذكي بحذف المنتجات أو تعديل إعدادات الموقع أو كلمات المرور.');
    }

    if (blockedActions.length > 0) {
      for (const reason of blockedActions) {
        pushServerAiLog({
          action: 'blocked',
          productName: '—',
          summary: reason,
          status: 'blocked',
          commandText: commandRaw.slice(0, 200)
        });
      }
    }

    const enrichedOperations: any[] = [];
    const seenAddNames = new Set<string>();

    for (let idx = 0; idx < parsedAi.operations.length; idx++) {
      const op = parsedAi.operations[idx];
      const actionRaw = String(op?.action || '').trim().toLowerCase();

      if (!ALLOWED_AI_ACTIONS.has(actionRaw)) {
        const msg = `تم رفض عملية غير مسموحة (${actionRaw || 'unknown'}) للصنف "${op?.name_ar || '—'}".`;
        blockedActions.push(msg);
        pushServerAiLog({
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
            price: price,
            qty1: qty1,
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
            warning: `هذا المنتج موجود بالفعل في قاعدة البيانات (${match.reason}: "${match.exact.name_ar}"). لن يتم تكرار إضافته — يمكنك تخطيه أو تحويله إلى تعديل.`,
            matchedProduct: summarizeRowForClient(match.exact),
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
            warning: 'هذا المنتج مكرر داخل نفس القائمة المرسلة — سيتم تخطي التكرار.',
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
            suggestions: match.suggestions.map(summarizeRowForClient),
            selected: true
          });
        }
      } else {
        // Update operation: match existing product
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
            matchedProduct: summarizeRowForClient(chosenRow),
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
                ? 'تم العثور على أكثر من صنف مشابه — اختر الصنف المقصود من القائمة قبل الحفظ.'
                : `لم يُعثر على منتج مطابق لـ "${nameAr}" في قاعدة البيانات.`,
            matchedProduct: null,
            suggestions: match.suggestions.map(summarizeRowForClient),
            selected: false
          });
        }
      }
    }

    return res.json({
      success: true,
      summary: String(parsedAi.summary || '').trim(),
      operations: enrichedOperations,
      blockedActions,
      catalogCount: liveRows.length
    });
  } catch (error: any) {
    console.error('Error in /api/admin-ai/parse:', error);
    return res.status(500).json({
      success: false,
      error: error?.message || 'حدث خطأ أثناء تحليل الأمر الذكي.'
    });
  }
});

// Execute approved AI operations directly against Supabase pharmacy_inventory
app.post('/api/admin-ai/execute', async (req, res) => {
  if (!requireOwnerRole(req, res)) return;

  try {
    const ops = Array.isArray(req.body?.operations) ? req.body.operations.slice(0, 100) : [];
    const commandText = typeof req.body?.commandText === 'string' ? req.body.commandText.slice(0, 300) : '';

    if (ops.length === 0) {
      return res.status(400).json({
        success: false,
        error: 'لا توجد عمليات معتمدة للتنفيذ.'
      });
    }

    // Fetch fresh live rows for authoritative duplicate detection & lookups
    const liveRows = await fetchLiveSupabaseInventory();
    const results: any[] = [];
    const savedRows: any[] = [];
    const createdLogs: ServerAiLog[] = [];

    for (const op of ops) {
      const action = String(op?.action || '').trim().toLowerCase();
      const productName = String(op?.name_ar || op?.name_en || '').trim();

      if (!ALLOWED_AI_ACTIONS.has(action)) {
        const msg = `تم حظر عملية غير مسموحة (${action || 'غير محددة'}).`;
        const log = pushServerAiLog({
          action: action || 'forbidden',
          productName: productName || '—',
          summary: msg,
          status: 'blocked',
          commandText
        });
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
        const msg = `رابط الصورة غير صالح للصنف "${productName}" (يجب أن يبدأ بـ http:// أو https://).`;
        const log = pushServerAiLog({
          action,
          productName,
          summary: msg,
          status: 'error',
          commandText
        });
        createdLogs.push(log);
        results.push({ id: op?.id, status: 'error', message: msg });
        continue;
      }

      if (action === 'add') {
        // Authoritative duplicate check right before insert
        const dup = findMatchingInventoryRow(liveRows, {
          name: productName,
          nameEn: op?.name_en,
          barcode: op?.barcode,
          code: op?.code
        });

        if (dup.exact) {
          const msg = `تم منع التكرار: "${productName}" موجود بالفعل (${dup.reason}: "${dup.exact.name_ar}").`;
          const log = pushServerAiLog({
            action: 'add',
            productName,
            itemKey: String(dup.exact.item_key),
            summary: msg,
            status: 'duplicate',
            commandText
          });
          createdLogs.push(log);
          results.push({
            id: op?.id,
            status: 'duplicate',
            message: msg,
            existingItem: summarizeRowForClient(dup.exact)
          });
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

          const msg = `تمت إضافة الصنف "${productName}" بنجاح (السعر: ${price} ج.م، الكمية: ${qty1} ${insertPayload.unit1}).`;
          const log = pushServerAiLog({
            action: 'add',
            productName,
            itemKey: String(savedRow.item_key),
            summary: msg,
            changes: {
              price: { before: null, after: price },
              qty1: { before: null, after: qty1 },
              ...(rawImg ? { image_data_url: { before: null, after: rawImg } } : {})
            },
            status: 'success',
            commandText
          });
          createdLogs.push(log);
          results.push({ id: op?.id, status: 'success', message: msg, savedRow });
        } catch (err: any) {
          const msg = `فشل حفظ "${productName}" في Supabase: ${err?.message || err}`;
          const log = pushServerAiLog({
            action: 'add',
            productName,
            summary: msg,
            status: 'error',
            commandText
          });
          createdLogs.push(log);
          results.push({ id: op?.id, status: 'error', message: msg });
        }
      } else {
        // Update existing product (never deletes!)
        const match = findMatchingInventoryRow(liveRows, {
          itemKey: op?.item_key,
          name: productName,
          nameEn: op?.name_en,
          barcode: op?.barcode,
          code: op?.code
        });

        if (!match.exact) {
          const msg = `تعذر العثور على المنتج "${productName}" لتحديثه في قاعدة البيانات.`;
          const log = pushServerAiLog({
            action,
            productName,
            summary: msg,
            status: 'error',
            commandText
          });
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
          if (op?.unit1 && String(op.unit1).trim()) {
            patch.unit1 = String(op.unit1).trim();
          }
          if (op?.qty2 !== null && op?.qty2 !== undefined && op?.qty2 !== '') {
            const newQty2 = parseSafeNumber(op.qty2);
            if (newQty2 !== null) {
              const rounded2 = Math.round(newQty2);
              patch.qty2 = rounded2;
              changes.qty2 = { before: Number(existing.qty2) || 0, after: rounded2 };
            }
          }
          if (op?.unit2 && String(op.unit2).trim()) {
            patch.unit2 = String(op.unit2).trim();
          }
        }
        if (wantImg && rawImg) {
          patch.image_data_url = rawImg;
          changes.image_data_url = { before: existing.image_data_url || null, after: rawImg };
        }
        if (action === 'update') {
          if (op?.active && String(op.active).trim()) {
            patch.active = String(op.active).trim();
            changes.active = { before: existing.active || null, after: patch.active };
          }
          if (op?.company && String(op.company).trim()) {
            patch.company = String(op.company).trim();
            changes.company = { before: existing.company || null, after: patch.company };
          }
          if (op?.name_en && String(op.name_en).trim()) {
            patch.name_en = String(op.name_en).trim();
            changes.name_en = { before: existing.name_en || null, after: patch.name_en };
          }
        }

        if (Object.keys(patch).length === 0) {
          results.push({
            id: op?.id,
            status: 'error',
            message: `لا توجد حقول صالحة للتعديل على "${existing.name_ar}".`
          });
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
          if (changes.image_data_url) changeLabels.push('تم تحديث رابط الصورة');
          if (changes.active) changeLabels.push('تم تحديث المادة الفعالة');

          const msg = `تم تحديث "${existing.name_ar}" بنجاح (${changeLabels.join(' • ')}).`;
          const log = pushServerAiLog({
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
          const log = pushServerAiLog({
            action,
            productName: String(existing.name_ar),
            itemKey: String(existing.item_key),
            summary: msg,
            status: 'error',
            commandText
          });
          createdLogs.push(log);
          results.push({ id: op?.id, status: 'error', message: msg });
        }
      }
    }

    const { usingServiceRole } = getSupabaseServerConfig();
    return res.json({
      success: true,
      results,
      savedRows,
      logs: createdLogs,
      usingServiceRole
    });
  } catch (error: any) {
    console.error('Error in /api/admin-ai/execute:', error);
    return res.status(500).json({
      success: false,
      error: error?.message || 'حدث خطأ أثناء تنفيذ العمليات في Supabase.'
    });
  }
});

// Get recent server-side AI operation logs
app.get('/api/admin-ai/logs', (req, res) => {
  if (!requireOwnerRole(req, res)) return;
  return res.json({
    success: true,
    logs: serverAiLogs
  });
});

// Shared server-side enrichment helper for AI operations against live Supabase rows
function enrichAiOperations(rawOps: any[], liveRows: any[], commandRaw: string, blockedActions: string[]) {
  const enrichedOperations: any[] = [];
  const seenAddNames = new Set<string>();

  for (let idx = 0; idx < rawOps.length; idx++) {
    const op = rawOps[idx];
    const actionRaw = String(op?.action || '').trim().toLowerCase();

    if (!ALLOWED_AI_ACTIONS.has(actionRaw)) {
      const msg = `تم رفض عملية غير مسموحة (${actionRaw || 'unknown'}) للصنف "${op?.name_ar || '—'}".`;
      blockedActions.push(msg);
      pushServerAiLog({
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
          matchedProduct: summarizeRowForClient(match.exact),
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
          suggestions: match.suggestions.map(summarizeRowForClient),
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
          matchedProduct: summarizeRowForClient(chosenRow),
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
          suggestions: match.suggestions.map(summarizeRowForClient),
          selected: false
        });
      }
    }
  }

  return enrichedOperations;
}

// Shared helper to execute approved/auto AI operations on live Supabase pharmacy_inventory
async function runOperationsOnSupabase(ops: any[], liveRows: any[], commandText: string) {
  const results: any[] = [];
  const savedRows: any[] = [];
  const createdLogs: ServerAiLog[] = [];

  for (const op of ops) {
    const action = String(op?.action || '').trim().toLowerCase();
    const productName = String(op?.name_ar || op?.name_en || '').trim();

    if (!ALLOWED_AI_ACTIONS.has(action)) {
      const msg = `تم حظر عملية غير مسموحة (${action || 'غير محددة'}).`;
      const log = pushServerAiLog({ action: action || 'forbidden', productName: productName || '—', summary: msg, status: 'blocked', commandText });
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
      const log = pushServerAiLog({ action, productName, summary: msg, status: 'error', commandText });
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
        const log = pushServerAiLog({ action: 'add', productName, itemKey: String(dup.exact.item_key), summary: msg, status: 'duplicate', commandText });
        createdLogs.push(log);
        results.push({ id: op?.id, status: 'duplicate', message: msg, existingItem: summarizeRowForClient(dup.exact) });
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
        const log = pushServerAiLog({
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
        const log = pushServerAiLog({ action: 'add', productName, summary: msg, status: 'error', commandText });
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
        const log = pushServerAiLog({ action, productName, summary: msg, status: 'error', commandText });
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
        const log = pushServerAiLog({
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
        const log = pushServerAiLog({ action, productName: String(existing.name_ar), itemKey: String(existing.item_key), summary: msg, status: 'error', commandText });
        createdLogs.push(log);
        results.push({ id: op?.id, status: 'error', message: msg });
      }
    }
  }

  return { results, savedRows, createdLogs };
}

// Conversational ChatGPT-style Admin Assistant endpoint
app.post('/api/admin-ai/chat', async (req, res) => {
  if (!requireOwnerRole(req, res)) return;

  try {
    const message = typeof req.body?.message === 'string' ? req.body.message.trim() : '';
    const history = Array.isArray(req.body?.history) ? req.body.history.slice(-10) : [];
    const pendingOps = Array.isArray(req.body?.pendingOperations) ? req.body.pendingOperations.slice(0, 100) : [];
    const excelRows = Array.isArray(req.body?.items) ? req.body.items.slice(0, 100) : null;
    const mode = req.body?.mode === 'auto' ? 'auto' : 'preview';

    if (!message && (!excelRows || excelRows.length === 0)) {
      return res.status(400).json({ success: false, error: 'اكتب رسالة أو ارفع ملف Excel للبدء.' });
    }

    const ai = getAIClient();
    if (!ai) {
      return res.status(503).json({
        success: false,
        error: 'خدمة Gemini غير مهيأة حالياً (مفتاح GEMINI_API_KEY غير متوفر على السيرفر).'
      });
    }

    // Load fresh live catalog snapshot from Supabase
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
        out.push(summarizeRowForClient(r));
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

    // Collect candidate matches for the user's message so Gemini answers with real prices/quantities
    const queryTokens = normAr(message)
      .split(' ')
      .filter((t) => t.length >= 2 && !/^\d+$/.test(t) && !['سعر', 'كمية', 'كميه', 'اضف', 'أضف', 'عدل', 'عدّل', 'غير', 'غيّر', 'صنف', 'دواء', 'منتج', 'صورة', 'رابط', 'جنيه', 'علبة', 'علبه', 'عندنا', 'هل', 'فيه', 'كام', 'ايه', 'إيه'].includes(t));

    const matchedForContext: any[] = [];
    if (queryTokens.length > 0) {
      for (const r of liveRows) {
        if (matchedForContext.length >= 15) break;
        const hay = `${normAr(r.name_ar)} ${normAr(r.name_en)} ${normAr(r.active)}`.trim();
        if (queryTokens.some((t) => hay.includes(t))) {
          matchedForContext.push(summarizeRowForClient(r));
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
2. تنفيذ أوامر إدارة المنتجات:
   - "add": إضافة صنف جديد.
   - "update_price": تعديل سعر منتج.
   - "update_qty": تعديل كمية منتج.
   - "update_image": إضافة/تغيير رابط صورة منتج.
   - "update": تعديل أكثر من حقل معاً.
3. **جلب صور العلب الحقيقية تلقائياً** (intent = "fetch_real_images"): المساعد مزود بمحرك بحث تلقائي يجلب صور علب الأدوية المصرية الحقيقية من الإنترنت دفعةً تلو الأخرى ويحفظها مباشرة في Supabase (دون المساس بـ ${realCustomImgCount} صورة حقيقية محفوظة مسبقاً). استخدم intent = "fetch_real_images" **فقط** عندما يعطي المدير أمراً مباشراً لبدء جلب الصور (مثل: "جلب صور العلب"، "ضيف صور للأصناف اللي ملهاش صور"، "ابدأ البحث عن الصور"). **ممنوع منعاً باتاً** استخدامه عندما يسأل المدير سؤالاً أو يشتكي (مثل: "فين الشريط؟"، "مش ظاهر"، "مش شغال"، "ليه بيكرر؟") — في تلك الحالة اجعل intent = "chat" ورد بصراحة واختصار وأخبره أن يضغط Ctrl + F5 لتحديث المتصفح لو زر «جلب صور العلب تلقائياً» الوردي غير ظاهر أعلى المساعد.
4. **صور عامة افتراضية حسب الشكل الدوائي** (intent = "auto_assign_images"): استخدم هذا الـ intent **فقط** إذا طلب المدير صراحةً وضع صور عامة/افتراضية/مؤقتة حسب الشكل الدوائي.
5. تأكيد أو إلغاء العمليات المعلقة عند قول المدير مثلاً «تمام نفّذ» أو «موافق» أو «احفظ» (intent = "confirm_pending") أو «إلغاء» / «بلاش» (intent = "cancel_pending").
6. فهم التعديلات اللاحقة بالاعتماد على سياق المحادثة السابقة (مثلاً لو قال «خليه 60 بدل 45»).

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

العمليات المعلقة حالياً بانتظار موافقة المدير:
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
                reply: { type: 'string', description: 'Natural friendly Arabic assistant reply' },
                intent: {
                  type: 'string',
                  description: 'One of: chat, query, action, confirm_pending, cancel_pending'
                },
                filterMode: {
                  type: 'string',
                  description: 'Optional card list filter for queries: none, search, low_stock, out_of_stock, missing_image'
                },
                blockedActions: {
                  type: 'array',
                  items: { type: 'string' },
                  description: 'Arabic reasons if forbidden operations (delete/settings) were requested'
                },
                operations: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      action: { type: 'string', description: 'add, update_price, update_qty, update_image, or update' },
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
      const status = hitRateLimit ? 429 : 502;
      return res.status(status).json({
        success: false,
        error: hitRateLimit
          ? 'تم استهلاك الحد المسموح لطلبات Gemini حالياً. يرجى المحاولة بعد قليل.'
          : lastErr || 'تعذر الاتصال بالمساعد الذكي.'
      });
    }

    const blockedActions: string[] = Array.isArray(parsed.blockedActions)
      ? parsed.blockedActions.map((b: any) => String(b).trim()).filter(Boolean)
      : [];

    if (message && FORBIDDEN_KEYWORD_RE.test(message) && blockedActions.length === 0 && (!parsed.operations || parsed.operations.length === 0)) {
      if (/(?:حذف|احذف|امسح|مسح|delete|remove|اعدادات|إعدادات|كلمة\s*المرور|باسورد|settings|password)/i.test(message)) {
        blockedActions.push('غير مسموح للمساعد الذكي بحذف المنتجات أو تعديل إعدادات الموقع أو كلمات المرور.');
      }
    }

    const newBlockedLogs: ServerAiLog[] = [];
    for (const reason of blockedActions) {
      newBlockedLogs.push(
        pushServerAiLog({ action: 'blocked', productName: '—', summary: reason, status: 'blocked', commandText: message.slice(0, 200) })
      );
    }

    const intent = String(parsed.intent || 'chat').trim();
    let filterMode = String(parsed.filterMode || 'none').trim();
    const isExplicitGenericAutoImg =
      intent === 'auto_assign_images' &&
      !/(?:صح|حقيقي|حقيقية|فعلي|علب|لازم|متخلف|عبط|زعل|مش قادر|تبدل)/i.test(message);

    if (isExplicitGenericAutoImg) filterMode = 'missing_image';

    // Prepare clean deduplicated product cards for query responses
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
      return res.json({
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
      return res.json({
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
      return res.json({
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

    // Case 1: User confirmed pending operations inside chat ("تمام نفذ")
    if (intent === 'confirm_pending' && pendingOps.length > 0) {
      const readyPending = pendingOps.filter((p: any) => p.status === 'ready' && p.selected !== false);
      if (readyPending.length > 0) {
        const exec = await runOperationsOnSupabase(readyPending, liveRows, message);
        const okCount = exec.results.filter((r) => r.status === 'success').length;
        return res.json({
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

    // Case 2: User cancelled pending operations
    if (intent === 'cancel_pending') {
      return res.json({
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

    // Case 3: Gemini extracted product operations
    const rawOps = Array.isArray(parsed.operations) ? parsed.operations : [];
    if (rawOps.length > 0) {
      const enriched = enrichAiOperations(rawOps, liveRows, message, blockedActions);
      const readyOps = enriched.filter((op) => op.status === 'ready');

      if (mode === 'auto' && readyOps.length > 0) {
        const exec = await runOperationsOnSupabase(readyOps, liveRows, message);
        const okMsgs = exec.results.filter((r) => r.status === 'success').map((r) => `✅ ${r.message}`);
        const warnMsgs = enriched
          .filter((o) => o.status !== 'ready')
          .map((o) => `⚠️ ${o.name_ar}: ${o.warning || 'يحتاج مراجعة'}`);
        const errMsgs = exec.results.filter((r) => r.status !== 'success').map((r) => `⚠️ ${r.message}`);

        const finalReply = [parsed.reply, ...okMsgs, ...errMsgs, ...warnMsgs]
          .filter(Boolean)
          .join('\n');

        return res.json({
          success: true,
          reply: finalReply,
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

      // Preview mode (or auto mode where items are duplicate/need disambiguation)
      return res.json({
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

    // Case 4: Pure chat / live query response
    return res.json({
      success: true,
      reply: parsed.reply,
      intent,
      filterMode,
      executed: false,
      blockedActions,
      logs: newBlockedLogs,
      matchedProducts: queryProducts
    });
  } catch (error: any) {
    console.error('Error in /api/admin-ai/chat:', error);
    return res.status(500).json({
      success: false,
      error: error?.message || 'حدث خطأ في المساعد الذكي.'
    });
  }
});

// Real Egyptian medicine box photo batch fetcher (uses same DuckDuckGo engine as Netlify function)
const GENERIC_MED_TOKENS = new Set([
  'tab', 'tabs', 'tablet', 'tablets', 'cap', 'caps', 'capsule', 'capsules',
  'syp', 'syrup', 'susp', 'suspension', 'drop', 'drops', 'amp', 'amps', 'ampoule',
  'vial', 'inj', 'injection', 'cream', 'cr', 'oint', 'ointment', 'gel', 'lotion',
  'spray', 'spr', 'sachet', 'sachets', 'supp', 'suppository', 'soap', 'shampoo',
  'wash', 'oil', 'serum', 'powder', 'sol', 'solution', 'pack', 'box', 'bottle',
  'extra', 'plus', 'forte', 'sr', 'xr', 'er', 'mr', 'od', 'ds', 'max', 'new', 'care',
  'mg', 'gm', 'g', 'ml', 'mcg', 'iu', 'f', 'm', 's', 'h', 'p', 'c',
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
      if (p.length < 3 || /^\d+$/.test(p)) return false;
      const base = stripArDefinite(p);
      return !GENERIC_MED_TOKENS.has(p) && !GENERIC_MED_TOKENS.has(base);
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
  return extractBrandTokens(nameAr, nameEn).length > 0;
}

function decodeURIComponentSafe(val: string): string {
  try { return decodeURIComponent(val); } catch { return val; }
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
  const isCosmetic = COSMETIC_HINT_RE.test(`${cleanEn} ${cleanAr}`);
  const queries: string[] = [];
  if (cleanEn && /[a-zA-Z]{3,}/.test(cleanEn)) {
    const baseEn = cleanEn.replace(/\b(\d+)\s*(?:tab|tabs|cap|caps|supp|ml|gm|g|mg)\b/gi, '$1').trim();
    queries.push(isCosmetic ? baseEn : `${baseEn} egypt`);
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
  { want: /(?:syrup|syp|susp|شراب|معلق)/i, reject: /(?:vaseline|petroleum\s*jelly|فازلين|cream|ointment|كريم|مرهم|soap|صابون|shampoo|شامبو|injection|ampoule|حقن|امبول)/i },
  { want: /(?:tab|tabs|tablet|cap|caps|capsule|اقراص|قرص|كبسول)/i, reject: /(?:vaseline|petroleum\s*jelly|فازلين|shampoo|شامبو|soap|صابون|lotion|لوشن)/i },
  { want: /(?:cream|oint|gel|كريم|مرهم|جل)/i, reject: /(?:syrup|شراب|injection|ampoule|حقن|امبول|capsule|كبسول)/i },
  { want: /(?:amp|vial|inj|امبول|فيال|حقن)/i, reject: /(?:vaseline|فازلين|shampoo|شامبو|soap|صابون|cream|كريم)/i },
  { want: /(?:supp|لبوس|تحاميل)/i, reject: /(?:syrup|شراب|shampoo|شامبو|soap|صابون)/i }
];

function hasDosageFormConflict(productFullName: string, resultTitle: string): boolean {
  for (const rule of DOSAGE_CONFLICTS) {
    if (rule.want.test(productFullName) && rule.reject.test(resultTitle)) return true;
  }
  return false;
}

function scoreImageCandidate(brandTokens: string[], resultTitle: string, resultUrl: string, productFullName: string): number {
  if (brandTokens.length === 0) return -1;
  if (REJECT_IMAGE_TITLE_RE.test(resultTitle) || REJECT_IMAGE_TITLE_RE.test(resultUrl)) return -1;
  if (hasDosageFormConflict(productFullName, resultTitle)) return -1;
  const combined = `${resultTitle} ${decodeURIComponentSafe(resultUrl)}`;
  const allWords = new Set(normAr(combined).split(' ').map(stripArDefinite).filter(Boolean));
  const compactCombined = normAr(combined).replace(/\s+/g, '');
  let matchedBrand = false;
  let score = 0;
  const enTokens = brandTokens.filter((t) => /^[a-z0-9]+$/.test(t) && t.length >= 3);
  const arTokens = brandTokens.filter((t) => !/^[a-z0-9]+$/.test(t) && t.length >= 3);
  for (const tok of enTokens) {
    if (allWords.has(tok)) { matchedBrand = true; score += 50; }
    else if (tok.length >= 5 && compactCombined.includes(tok)) { matchedBrand = true; score += 35; }
  }
  for (const tok of arTokens) {
    if (allWords.has(tok)) { matchedBrand = true; score += 45; }
    else if (tok.length >= 5 && compactCombined.includes(tok)) { matchedBrand = true; score += 25; }
  }
  if (!matchedBrand) return -1;
  const wantSupp = /(?:supp|لبوس|تحاميل)/i.test(productFullName);
  const wantSyrup = /(?:syrup|syp|susp|شراب|معلق)/i.test(productFullName);
  const wantCream = /(?:cream|oint|gel|كريم|مرهم|جل)/i.test(productFullName);
  const wantTab = /(?:tab|tabs|tablet|cap|caps|capsule|اقراص|قرص|كبسول)/i.test(productFullName);
  if (wantSupp && /(?:supp|suppositor|свеч|لبوس)/i.test(resultTitle)) score += 30;
  if (wantSyrup && /(?:syrup|susp|sirop|شراب|معلق)/i.test(resultTitle)) score += 30;
  if (wantCream && /(?:cream|krem|oint|gel|كريم|مرهم|جل)/i.test(resultTitle)) score += 30;
  if (wantTab && /(?:tab|cap|قرص|اقراص|كبسول)/i.test(resultTitle)) score += 20;
  if (wantSupp && /(?:cream|крем|كريم|oint)/i.test(resultTitle) && !/(?:supp|suppositor|свеч|لبوس)/i.test(resultTitle)) score -= 40;
  if (EGYPT_PHARMACY_DOMAIN_RE.test(combined)) score += 25;
  if (enTokens[0] && new RegExp(`(?<!-)\\b${enTokens[0]}\\b`, 'i').test(resultTitle)) score += 10;
  if (enTokens[0] && new RegExp(`bi[-\\s]?${enTokens[0]}`, 'i').test(resultTitle) && !/bi[-\s]?/i.test(productFullName)) score -= 20;
  return score;
}

function decodeHtmlEntities(str: string): string {
  return str.replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');
}

async function fetchUrlWithTimeout(url: string, init: RequestInit, timeoutMs = 6500): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try { return await fetch(url, { ...init, signal: controller.signal }); }
  finally { clearTimeout(timer); }
}

async function searchYandexImages(query: string, brandTokens: string[], productFullName: string): Promise<{ imageUrl: string; title: string; score: number } | null> {
  const res = await fetchUrlWithTimeout(
    `https://yandex.com/images/search?text=${encodeURIComponent(query)}`,
    {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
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
  try { parsed = JSON.parse(decodeHtmlEntities(stateMatch[1])); } catch { return null; }
  const entities = parsed?.initialState?.serpList?.items?.entities || parsed?.serpList?.items?.entities || {};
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
    if (!best || score > best.score) best = { imageUrl: thumb, title, score };
  }
  return best;
}

async function searchRealMedicineBoxImage(nameAr: string, nameEn?: string): Promise<{ imageUrl: string; title: string } | null> {
  if (!isReadableMedicineName(nameAr, nameEn)) return null;
  const brandTokens = extractBrandTokens(nameAr, nameEn);
  const productFullName = `${nameAr || ''} ${nameEn || ''}`.trim();
  const queries = buildSearchQueries(nameAr, nameEn);
  for (const query of queries) {
    try {
      const hit = await searchYandexImages(query, brandTokens, productFullName);
      if (hit) return { imageUrl: hit.imageUrl, title: hit.title };
    } catch { /* try next */ }
  }
  const uaHeaders = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    'Accept-Language': 'ar-EG,ar;q=0.9,en;q=0.8'
  };
  for (const query of queries.slice(0, 1)) {
    try {
      const pageRes = await fetchUrlWithTimeout(`https://duckduckgo.com/?q=${encodeURIComponent(query)}&iax=images&ia=images`, { headers: uaHeaders }, 5000);
      if (!pageRes.ok) continue;
      const html = await pageRes.text();
      const vqd = (html.match(/vqd=(?:'|")?([0-9-]+)(?:'|")?/) || html.match(/vqd\s*[:=]\s*['"]([0-9-]+)['"]/))?.[1];
      if (!vqd) continue;
      const jsonRes = await fetchUrlWithTimeout(`https://duckduckgo.com/i.js?l=wt-wt&o=json&q=${encodeURIComponent(query)}&vqd=${encodeURIComponent(vqd)}&f=,,,&p=1`, { headers: { ...uaHeaders, Referer: 'https://duckduckgo.com/', Accept: 'application/json' } }, 5000);
      if (!jsonRes.ok) continue;
      const data: any = await jsonRes.json().catch(() => null);
      for (const item of (Array.isArray(data?.results) ? data.results.slice(0, 12) : [])) {
        const title = String(item?.title || '').trim();
        const rawUrl = String(item?.url || item?.image || '').trim();
        const thumb = String(item?.thumbnail || '').trim();
        if (!thumb || !thumb.startsWith('https://')) continue;
        if (scoreImageCandidate(brandTokens, title, rawUrl, productFullName) >= 20) return { imageUrl: thumb, title };
      }
    } catch { /* ignore */ }
  }
  return null;
}

app.post('/api/admin-ai/fetch-images', async (req, res) => {
  if (!requireOwnerRole(req, res)) return;
  try {
    const items = Array.isArray(req.body?.items) ? req.body.items.slice(0, 15) : [];
    const saveToSupabase = req.body?.saveToSupabase !== false;
    if (items.length === 0) {
      return res.status(400).json({ success: false, error: 'لا توجد أصناف لجلب صورها.' });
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
            return { item_key: itemKey, name_ar: nameAr, status: 'error' as const, message: 'بيانات الصنف غير مكتملة' };
          }
          if (!isReadableMedicineName(nameAr, nameEn)) {
            return { item_key: itemKey, name_ar: nameAr, status: 'not_found' as const, message: 'اسم غير واضح' };
          }
          try {
            const found = await searchRealMedicineBoxImage(nameAr, nameEn);
            if (!found) {
              return { item_key: itemKey, name_ar: nameAr, status: 'not_found' as const, message: 'لم يُعثر على صورة مطابقة بثقة' };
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
            return { item_key: itemKey, name_ar: nameAr, status: 'updated' as const, image_url: found.imageUrl, title: found.title };
          } catch (err: any) {
            return { item_key: itemKey, name_ar: nameAr, status: 'error' as const, message: err?.message || 'فشل الحفظ' };
          }
        })
      );
      for (const r of chunkResults) {
        if (r.status === 'updated') updatedCount++;
        results.push(r);
      }
    }
    if (updatedCount > 0 && saveToSupabase) {
      pushServerAiLog({
        action: 'update_image',
        productName: `${updatedCount} صنف`,
        summary: `تم جلب وحفظ ${updatedCount} صورة علبة حقيقية تلقائياً في Supabase.`,
        status: 'success',
        commandText: 'جلب صور العلب الحقيقية تلقائياً'
      });
    }
    return res.json({ success: true, results, updatedCount });
  } catch (err: any) {
    console.error('Error in /api/admin-ai/fetch-images:', err);
    return res.status(500).json({ success: false, error: err?.message || 'حدث خطأ أثناء جلب صور المنتجات.' });
  }
});

// Mount Vite middleware in development, or serve dist in production
const isProduction = process.env.NODE_ENV === 'production';

async function startServer() {
  if (!isProduction) {
    const vite = await createViteServer({
      server: { middlewareMode: true, host: '0.0.0.0', hmr: false },
      appType: 'spa'
    });

    // Vite 6 in middlewareMode still injects /@vite/client which attempts a WebSocket
    // connection to port 24678 even when hmr is false. Serve a clean HMR-disabled stub
    // that preserves CSS style injection while preventing failed WebSocket errors.
    app.get('/@vite/client', (_req, res) => {
      res.type('application/javascript').send(`
const sheetsMap = new Map();

export function updateStyle(id, content) {
  let style = sheetsMap.get(id);
  if (!style) {
    style = document.createElement('style');
    style.setAttribute('type', 'text/css');
    style.setAttribute('data-vite-dev-id', id);
    style.textContent = content;
    document.head.appendChild(style);
    sheetsMap.set(id, style);
  } else {
    style.textContent = content;
  }
}

export function removeStyle(id) {
  const style = sheetsMap.get(id);
  if (style) {
    document.head.removeChild(style);
    sheetsMap.delete(id);
  }
}

export function createHotContext() {
  return {
    data: {},
    accept() {},
    acceptExports() {},
    dispose() {},
    prune() {},
    decline() {},
    invalidate() {},
    on() {},
    off() {},
    send() {},
  };
}

export function injectQuery(url) {
  return url;
}

export class ErrorOverlay extends HTMLElement {}
if (typeof customElements !== 'undefined' && !customElements.get('vite-error-overlay')) {
  customElements.define('vite-error-overlay', ErrorOverlay);
}
`.trim());
    });

    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.use((_req, res) => {
      res.sendFile(path.resolve(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server running at http://0.0.0.0:${PORT} (${isProduction ? 'production' : 'development'})`);
  });
}

startServer();
