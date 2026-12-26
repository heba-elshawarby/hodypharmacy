import React, { useState, useEffect, useRef } from 'react';
import * as XLSX from 'xlsx';
import {
  Medicine,
  AdminRole,
  AiParsedOperation,
  AiOperationLog,
  AiProductSnapshot,
  AiOperationAction,
  AiChatMessage
} from '../types';
import {
  sendAdminAiChatMessage,
  executeAdminAiOperations,
  fetchAdminAiLogs,
  appendAdminAiLogs,
  mapRawMedicine,
  saveLocalInventory,
  forceReloadRemoteInventory,
  bulkUpsertMedicinesRemote,
  updateMedicineRemote,
  fetchRealMedicineImagesBatch
} from '../services/api';
import { getMedicineImageUrl } from '../utils/medicineImage';
import {
  Bot,
  Send,
  FileSpreadsheet,
  CheckCircle2,
  AlertTriangle,
  XCircle,
  Loader2,
  RefreshCw,
  Image as ImageIcon,
  History,
  Ban,
  ArrowLeftRight,
  Trash2,
  CheckSquare,
  Square,
  Zap,
  ShieldCheck,
  Plus,
  X,
  User
} from 'lucide-react';

interface AdminAiAssistantProps {
  medicines: Medicine[];
  onUpdateMedicines: (updated: Medicine[]) => void;
  adminRole?: AdminRole;
  onPreviewCustomerStore?: () => void;
}

const CHAT_STORAGE_KEY = 'shawarbi_admin_ai_chat_v1';
const MODE_STORAGE_KEY = 'shawarbi_admin_ai_mode_v1';

const ACTION_LABELS: Record<string, { label: string; bg: string; text: string; border: string }> = {
  add: { label: 'إضافة جديد', bg: 'bg-emerald-50', text: 'text-emerald-800', border: 'border-emerald-200' },
  update_price: { label: 'تعديل السعر', bg: 'bg-blue-50', text: 'text-blue-800', border: 'border-blue-200' },
  update_qty: { label: 'تعديل الكمية', bg: 'bg-indigo-50', text: 'text-indigo-800', border: 'border-indigo-200' },
  update_image: { label: 'تحديث الصورة', bg: 'bg-purple-50', text: 'text-purple-800', border: 'border-purple-200' },
  update: { label: 'تعديل بيانات', bg: 'bg-sky-50', text: 'text-sky-800', border: 'border-sky-200' },
  blocked: { label: 'محظور', bg: 'bg-rose-50', text: 'text-rose-800', border: 'border-rose-200' }
};

const STARTER_PROMPTS: Array<{ title: string; subtitle: string; text: string }> = [
  {
    title: 'إضافة صنف جديد',
    subtitle: 'أضف الاسم والسعر والكمية',
    text: 'أضف صنف جديد باسم بانادول إكسترا بسعر 45 جنيه وكمية 20 علبة'
  },
  {
    title: 'النواقص في المخزون',
    subtitle: 'اسأل عن الأصناف القليلة',
    text: 'إيه الأصناف اللي كميتها قليلة في الصيدلية؟'
  },
  {
    title: 'تعديل سعر منتج',
    subtitle: 'غيّر السعر في ثانية',
    text: 'غيّر سعر دواء تجريبي لـ 60 جنيه'
  },
  {
    title: 'تعديل كمية صنف',
    subtitle: 'حدّث الرصيد المتاح',
    text: 'خلّي كمية دواء تجريبي 50 علبة'
  },
  {
    title: 'أصناف بدون صورة',
    subtitle: 'اعرض المنتجات الناقصة صور',
    text: 'وريني أصناف ملهاش صور'
  },
  {
    title: 'جلب صور العلب الحقيقية',
    subtitle: 'بحث وحفظ تلقائي لكل الأصناف',
    text: 'جلب صور العلب الحقيقية تلقائياً للأصناف اللي ملهاش صور'
  },
  {
    title: 'استعلام سريع',
    subtitle: 'ملخص كامل للمخزون',
    text: 'عندنا كام صنف في الصيدلية دلوقتي؟'
  }
];

function safeImageSrc(url?: string | null): string | null {
  if (!url || typeof url !== 'string') return null;
  const trimmed = url.trim();
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.href;
    }
  } catch {}
  return null;
}

function formatTime(iso: string): string {
  try {
    return new Date(iso).toLocaleTimeString('ar-EG', {
      hour: '2-digit',
      minute: '2-digit'
    });
  } catch {
    return '';
  }
}

function formatLogDate(iso: string): string {
  try {
    return new Date(iso).toLocaleString('ar-EG', {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit'
    });
  } catch {
    return iso;
  }
}

export const AdminAiAssistant: React.FC<AdminAiAssistantProps> = ({
  medicines,
  onUpdateMedicines,
  adminRole = 'owner',
  onPreviewCustomerStore
}) => {
  const [execMode, setExecMode] = useState<'preview' | 'auto'>(() => {
    try {
      return localStorage.getItem(MODE_STORAGE_KEY) === 'auto' ? 'auto' : 'preview';
    } catch {
      return 'preview';
    }
  });

  const [messages, setMessages] = useState<AiChatMessage[]>(() => {
    try {
      const saved = localStorage.getItem(CHAT_STORAGE_KEY);
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed)) return parsed.slice(-40);
      }
    } catch {}
    return [];
  });

  const [inputText, setInputText] = useState('');
  const [isSending, setIsSending] = useState(false);
  const [executingMsgId, setExecutingMsgId] = useState<string | null>(null);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [showLogs, setShowLogs] = useState(false);
  const [logs, setLogs] = useState<AiOperationLog[]>([]);
  const [loadingLogs, setLoadingLogs] = useState(false);
  const [brokenImages, setBrokenImages] = useState<Record<string, boolean>>({});
  const [isAutoAssigningImages, setIsAutoAssigningImages] = useState(false);
  const [inlineImgDrafts, setInlineImgDrafts] = useState<Record<string, string>>({});
  const [savingInlineKey, setSavingInlineKey] = useState<string | null>(null);
  const [savedInlineKeys, setSavedInlineKeys] = useState<Record<string, boolean>>({});
  const [imgFetchProgress, setImgFetchProgress] = useState<{
    running: boolean;
    done: number;
    total: number;
    updated: number;
    skipped: number;
    failed: number;
    recentThumbs: Array<{ key: string; name: string; url: string }>;
  } | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const chatEndRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const stopImgFetchRef = useRef(false);

  useEffect(() => {
    try {
      localStorage.setItem(MODE_STORAGE_KEY, execMode);
    } catch {}
  }, [execMode]);

  useEffect(() => {
    try {
      localStorage.setItem(CHAT_STORAGE_KEY, JSON.stringify(messages.slice(-40)));
    } catch {}
  }, [messages]);

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, isSending, imgFetchProgress?.running, imgFetchProgress?.done]);

  const loadLogs = async () => {
    setLoadingLogs(true);
    try {
      const loaded = await fetchAdminAiLogs(adminRole);
      setLogs(loaded);
    } finally {
      setLoadingLogs(false);
    }
  };

  useEffect(() => {
    if (showLogs) {
      loadLogs();
    }
  }, [showLogs]);

  // Helper to sync saved Supabase rows immediately into Admin + Storefront
  const applySavedRowsToInventory = (savedRows: Array<{ type: 'add' | 'update'; row: any }>) => {
    if (!Array.isArray(savedRows) || savedRows.length === 0) return;
    let nextList = [...medicines];
    for (const item of savedRows) {
      const mapped = mapRawMedicine(item.row);
      const idx = nextList.findIndex(
        (m) =>
          String(m.id) === String(mapped.id) ||
          (m.raw?.item_key && String(m.raw.item_key) === String(item.row?.item_key))
      );
      if (idx >= 0) {
        const existing = nextList[idx];
        nextList[idx] = {
          ...mapped,
          department: existing.department || mapped.department,
          category: existing.category || mapped.category,
          dose: mapped.dose || existing.dose,
          details: mapped.details || existing.details,
          img: item.row?.image_data_url ? item.row.image_data_url : (mapped.img || existing.img)
        };
      } else {
        nextList = [mapped, ...nextList];
      }
    }
    onUpdateMedicines(nextList);
    saveLocalInventory(nextList);
  };

  // Real bulk fill of generic dosage-form images for items whose RAW Supabase image_data_url is actually empty
  const runAutoAssignImages = async () => {
    if (isAutoAssigningImages) return;
    setIsAutoAssigningImages(true);
    try {
      const sourceList = medicines.length > 0 ? medicines : await forceReloadRemoteInventory();
      const modifiedMeds: Medicine[] = [];
      const updatedList = sourceList.map((m) => {
        const rawUrl = String(m.raw?.image_data_url || '').trim();
        const isEmptyInDb = rawUrl.length < 8;
        if (!isEmptyInDb) return m;
        const assignedUrl = getMedicineImageUrl({ ...m, img: '' }, true);
        const updatedMed: Medicine = {
          ...m,
          img: assignedUrl,
          raw: m.raw ? { ...m.raw, image_data_url: assignedUrl } : { item_key: String(m.id), image_data_url: assignedUrl }
        };
        modifiedMeds.push(updatedMed);
        return updatedMed;
      });

      if (modifiedMeds.length > 0) {
        const syncedCount = await bulkUpsertMedicinesRemote(modifiedMeds);
        onUpdateMedicines(updatedList);
        saveLocalInventory(updatedList);

        const logEntry: AiOperationLog = {
          id: `log_img_${Date.now()}`,
          timestamp: new Date().toISOString(),
          action: 'update_image',
          productName: `${syncedCount} صنف`,
          summary: `تم حفظ صور عامة حسب الشكل الدوائي لـ ${syncedCount} صنف كان رابط صورتهم فارغاً في Supabase.`,
          status: 'success',
          commandText: 'تعيين صور عامة للأصناف الفارغة'
        };
        const updatedLogs = await appendAdminAiLogs([logEntry]);
        setLogs(updatedLogs);

        setMessages((prev) => [
          ...prev,
          {
            id: `auto_img_done_${Date.now()}`,
            role: 'assistant',
            text: `✅ تم حفظ صور عامة (حسب الشكل الدوائي: أقراص/شراب/كريم...) لـ ${syncedCount} صنف كان بدون صورة في Supabase. *(ملحوظة: دي صور شكل دوائي مؤقتة — لو عاوز صورة العلبة الحقيقية لأي صنف اضغط «بحث صور» جنبه والصق الرابط واضغط حفظ.)*`,
            timestamp: new Date().toISOString()
          }
        ]);
      } else {
        setMessages((prev) => [
          ...prev,
          {
            id: `auto_img_done_${Date.now()}`,
            role: 'assistant',
            text: 'كل الصفوف في قاعدة البيانات فيها رابط صورة بالفعل (بعضها صور عامة مؤقتة من Unsplash). لاستبدالها بصور العلبة الحقيقية: اضغط «بحث صور» جنب أي صنف، انسخ رابط الصورة، الصقه واضغط حفظ (أو ارفع ملف Excel بالروابط).',
            timestamp: new Date().toISOString()
          }
        ]);
      }
    } catch (err: any) {
      setMessages((prev) => [
        ...prev,
        {
          id: `auto_img_err_${Date.now()}`,
          role: 'assistant',
          text: `حصل خطأ أثناء حفظ الصور في Supabase: ${err?.message || 'حاول مرة أخرى.'}`,
          timestamp: new Date().toISOString()
        }
      ]);
    } finally {
      setIsAutoAssigningImages(false);
    }
  };

  // Automatic real Egyptian medicine box photo fetcher (batches of 8, protects all existing custom/uploaded photos)
  const runRealBoxImageFetcher = async () => {
    if (imgFetchProgress?.running) return;
    stopImgFetchRef.current = false;

    const sourceList = medicines.length > 0 ? medicines : await forceReloadRemoteInventory();
    const seenKeys = new Set<string>();
    const targets: Array<{ item_key: string; name_ar: string; name_en?: string }> = [];

    for (const m of sourceList) {
      const itemKey = String(m.raw?.item_key || m.id || '').trim();
      if (!itemKey || seenKeys.has(itemKey)) continue;
      const rawUrl = String(m.raw?.image_data_url || '').trim();
      const needsRealImg = rawUrl.length < 8 || rawUrl.includes('unsplash.com');
      if (!needsRealImg) continue;
      const nameAr = String(m.raw?.name_ar || m.name || '').trim();
      const nameEn = String(m.raw?.name_en || '').trim() || undefined;
      if (!nameAr && !nameEn) continue;
      seenKeys.add(itemKey);
      targets.push({ item_key: itemKey, name_ar: nameAr || nameEn || '', name_en: nameEn });
    }

    if (targets.length === 0) {
      setMessages((prev) => [
        ...prev,
        {
          id: `real_img_none_${Date.now()}`,
          role: 'assistant',
          text: 'كل الأصناف في قاعدة البيانات عندها صور مخصصة حقيقية بالفعل! لو عاوز تغير صورة أي صنف، الصق رابطه مباشرة أو ارفع ملف Excel.',
          timestamp: new Date().toISOString()
        }
      ]);
      return;
    }

    setImgFetchProgress({
      running: true,
      done: 0,
      total: targets.length,
      updated: 0,
      skipped: 0,
      failed: 0,
      recentThumbs: []
    });

    const BATCH_SIZE = 8;
    let workingList = [...sourceList];
    let done = 0;
    let updated = 0;
    let skipped = 0;
    let failed = 0;
    let recentThumbs: Array<{ key: string; name: string; url: string }> = [];

    try {
      for (let i = 0; i < targets.length; i += BATCH_SIZE) {
        if (stopImgFetchRef.current) break;
        const batch = targets.slice(i, i + BATCH_SIZE);

        try {
          const res = await fetchRealMedicineImagesBatch({
            items: batch,
            saveToSupabase: true,
            adminRole
          });

          const updatesByKey = new Map<string, string>();
          for (const r of res.results || []) {
            done++;
            if (r.status === 'updated' && r.image_url) {
              updated++;
              updatesByKey.set(r.item_key, r.image_url);
              recentThumbs = [
                { key: r.item_key, name: r.name_ar, url: r.image_url },
                ...recentThumbs.filter((t) => t.key !== r.item_key)
              ].slice(0, 16);
            } else if (r.status === 'error') {
              failed++;
            } else {
              skipped++;
            }
          }

          if (updatesByKey.size > 0) {
            workingList = workingList.map((m) => {
              const key = String(m.raw?.item_key || m.id || '').trim();
              const newUrl = updatesByKey.get(key);
              if (!newUrl) return m;
              return {
                ...m,
                img: newUrl,
                raw: m.raw
                  ? { ...m.raw, image_data_url: newUrl }
                  : { item_key: key, image_data_url: newUrl }
              };
            });
            onUpdateMedicines(workingList);
            saveLocalInventory(workingList);

            setMessages((prev) =>
              prev.map((msg) =>
                msg.matchedProducts
                  ? {
                      ...msg,
                      matchedProducts: msg.matchedProducts.map((p) => {
                        const newUrl = updatesByKey.get(p.item_key);
                        return newUrl ? { ...p, image_data_url: newUrl } : p;
                      })
                    }
                  : msg
              )
            );
          }
        } catch {
          done += batch.length;
          failed += batch.length;
        }

        setImgFetchProgress({
          running: !stopImgFetchRef.current && i + BATCH_SIZE < targets.length,
          done,
          total: targets.length,
          updated,
          skipped,
          failed,
          recentThumbs
        });

        if (!stopImgFetchRef.current && i + BATCH_SIZE < targets.length) {
          await new Promise((resolve) => setTimeout(resolve, 300));
        }
      }
    } finally {
      const wasStopped = stopImgFetchRef.current;
      stopImgFetchRef.current = false;

      setImgFetchProgress({
        running: false,
        done,
        total: targets.length,
        updated,
        skipped,
        failed,
        recentThumbs
      });

      if (updated > 0) {
        const updatedLogs = await appendAdminAiLogs([
          {
            id: `log_real_img_${Date.now()}`,
            timestamp: new Date().toISOString(),
            action: 'update_image',
            productName: `${updated} صنف`,
            summary: `تم جلب وحفظ ${updated} صورة علبة حقيقية في Supabase (تخطي غير مطابق: ${skipped}، فشل: ${failed}).`,
            status: 'success',
            commandText: 'جلب صور العلب الحقيقية تلقائياً'
          }
        ]);
        setLogs(updatedLogs);
      }

      setMessages((prev) => [
        ...prev,
        {
          id: `real_img_done_${Date.now()}`,
          role: 'assistant',
          text: wasStopped
            ? `⏸️ تم إيقاف جلب الصور مؤقتاً. تم حفظ ${updated} صورة علبة حقيقية في Supabase حتى الآن (فُحص ${done} من ${targets.length}، تم تخطي ${skipped} غير مطابق). يمكنك الضغط على الزر مرة أخرى للاستكمال.`
            : `✅ اكتمل جلب صور العلب الحقيقية! تم تحديث وحفظ ${updated} صورة علبة فعلية مباشرة في Supabase وظهرت في المتجر (فُحص ${done} صنف، تم تخطي ${skipped} صنف لعدم وجود تطابق دقيق للاسم، فشل: ${failed}).`,
          timestamp: new Date().toISOString()
        }
      ]);
    }
  };

  // Save a custom image URL for a single product card directly from chat to Supabase
  const saveInlineProductImage = async (itemKey: string, nameAr: string) => {
    const rawUrl = (inlineImgDrafts[itemKey] || '').trim();
    if (!rawUrl || !safeImageSrc(rawUrl)) {
      setMessages((prev) => [
        ...prev,
        {
          id: `img_val_${Date.now()}`,
          role: 'assistant',
          text: `من فضلك أدخل رابط صورة صحيح يبدأ بـ http:// أو https:// للصنف "${nameAr}".`,
          timestamp: new Date().toISOString()
        }
      ]);
      return;
    }

    setSavingInlineKey(itemKey);
    try {
      const existingMed = medicines.find(
        (m) => String(m.id) === String(itemKey) || (m.raw?.item_key && String(m.raw.item_key) === String(itemKey))
      );
      if (existingMed) {
        const updatedMed: Medicine = { ...existingMed, img: rawUrl };
        await updateMedicineRemote(updatedMed);
        const nextList = medicines.map((m) => (m === existingMed ? updatedMed : m));
        onUpdateMedicines(nextList);
        saveLocalInventory(nextList);
      } else {
        await executeAdminAiOperations({
          operations: [
            {
              id: `inline_${Date.now()}`,
              action: 'update_image',
              item_key: itemKey,
              name_ar: nameAr,
              price: null,
              qty1: null,
              unit1: 'علبة',
              qty2: null,
              unit2: 'شريط',
              image_url: rawUrl,
              status: 'ready',
              selected: true
            }
          ],
          commandText: `تحديث صورة ${nameAr}`,
          adminRole
        });
      }

      setSavedInlineKeys((prev) => ({ ...prev, [itemKey]: true }));
      setMessages((prev) =>
        prev.map((m) =>
          m.matchedProducts
            ? {
                ...m,
                matchedProducts: m.matchedProducts.map((p) =>
                  p.item_key === itemKey ? { ...p, image_data_url: rawUrl } : p
                )
              }
            : m
        )
      );
      setBrokenImages((prev) => ({ ...prev, [itemKey]: false }));
      const updatedLogs = await appendAdminAiLogs([
        {
          id: `log_inline_${Date.now()}`,
          timestamp: new Date().toISOString(),
          action: 'update_image',
          productName: nameAr,
          itemKey,
          summary: `تم حفظ رابط صورة مخصص للصنف "${nameAr}" مباشرة في Supabase.`,
          status: 'success'
        }
      ]);
      setLogs(updatedLogs);
    } catch (err: any) {
      setMessages((prev) => [
        ...prev,
        {
          id: `img_err_${Date.now()}`,
          role: 'assistant',
          text: `تعذر حفظ الصورة للصنف "${nameAr}": ${err?.message || 'حاول مرة أخرى.'}`,
          timestamp: new Date().toISOString()
        }
      ]);
    } finally {
      setSavingInlineKey(null);
    }
  };

  // Find latest message with pending operations so follow-ups like "تمام نفذ" work naturally
  const getLatestPendingOps = (): { msgId: string | null; ops: AiParsedOperation[] } => {
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      if (m.role === 'assistant' && Array.isArray(m.pendingOperations) && m.pendingOperations.length > 0) {
        return { msgId: m.id, ops: m.pendingOperations };
      }
    }
    return { msgId: null, ops: [] };
  };

  const sendMessage = async (
    textOverride?: string,
    excelAttachment?: { items: Record<string, any>[]; label: string }
  ) => {
    const cleanText = (textOverride !== undefined ? textOverride : inputText).trim();
    if ((!cleanText && !excelAttachment) || isSending) return;

    const userMsg: AiChatMessage = {
      id: `u_${Date.now()}`,
      role: 'user',
      text: cleanText || `ارفع وأضف المنتجات من ملف ${excelAttachment?.label}`,
      timestamp: new Date().toISOString(),
      attachmentLabel: excelAttachment?.label
    };

    const historyForApi = messages.slice(-10).map((m) => ({
      role: m.role,
      text: m.text
    }));
    const latestPending = getLatestPendingOps();

    setMessages((prev) => [...prev, userMsg]);
    if (textOverride === undefined) setInputText('');
    setIsSending(true);

    try {
      const res = await sendAdminAiChatMessage({
        message: cleanText,
        history: historyForApi,
        pendingOperations: latestPending.ops,
        items: excelAttachment?.items,
        mode: execMode,
        adminRole
      });

      if (Array.isArray(res.savedRows) && res.savedRows.length > 0) {
        applySavedRowsToInventory(res.savedRows);
      }

      if (Array.isArray(res.logs) && res.logs.length > 0) {
        const updatedLogs = await appendAdminAiLogs(res.logs);
        setLogs(updatedLogs);
      }

      if (res.clearPending && latestPending.msgId) {
        setMessages((prev) =>
          prev.map((m) =>
            m.id === latestPending.msgId ? { ...m, pendingOperations: [] } : m
          )
        );
      }

      const assistantMsg: AiChatMessage = {
        id: `a_${Date.now()}`,
        role: 'assistant',
        text: res.reply,
        timestamp: new Date().toISOString(),
        pendingOperations: res.pendingOperations && res.pendingOperations.length > 0 ? res.pendingOperations : undefined,
        executionResults: res.results && res.results.length > 0 ? res.results : undefined,
        blockedActions: res.blockedActions && res.blockedActions.length > 0 ? res.blockedActions : undefined,
        matchedProducts: res.matchedProducts && res.matchedProducts.length > 0 ? res.matchedProducts : undefined,
        filterMode: res.filterMode,
        actionHint: res.actionHint
      };

      setMessages((prev) => [...prev, assistantMsg]);

      // Execute automatic real medicine box photo fetcher or generic dosage-form fill when requested
      if (res.intent === 'fetch_real_images' || res.actionHint === 'fetch_real_images') {
        void runRealBoxImageFetcher();
      } else if (res.intent === 'auto_assign_images' || res.actionHint === 'auto_assign_images') {
        await runAutoAssignImages();
      }
    } catch (err: any) {
      const errMsg: AiChatMessage = {
        id: `err_${Date.now()}`,
        role: 'assistant',
        text: `حصل خطأ: ${err?.message || 'تعذر الاتصال بالخادم، حاول مرة أخرى.'}`,
        timestamp: new Date().toISOString()
      };
      setMessages((prev) => [...prev, errMsg]);
    } finally {
      setIsSending(false);
    }
  };

  const handleExcelUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    e.target.value = '';

    if (file.size > 5 * 1024 * 1024) {
      setMessages((prev) => [
        ...prev,
        {
          id: `err_${Date.now()}`,
          role: 'assistant',
          text: 'حجم ملف Excel كبير جداً (الحد الأقصى 5 ميجابايت).',
          timestamp: new Date().toISOString()
        }
      ]);
      return;
    }

    try {
      const buffer = await file.arrayBuffer();
      const workbook = XLSX.read(buffer, { type: 'array' });
      const firstSheet = workbook.SheetNames[0];
      if (!firstSheet) return;

      const rows = XLSX.utils
        .sheet_to_json<Record<string, any>>(workbook.Sheets[firstSheet], { defval: '' })
        .filter((r) => Object.values(r).some((v) => String(v ?? '').trim().length > 0))
        .slice(0, 100);

      if (rows.length === 0) {
        setMessages((prev) => [
          ...prev,
          {
            id: `err_${Date.now()}`,
            role: 'assistant',
            text: 'ملف Excel فارغ أو لا يحتوي على صفوف صالحة.',
            timestamp: new Date().toISOString()
          }
        ]);
        return;
      }

      await sendMessage(inputText.trim(), {
        items: rows,
        label: `${file.name} (${rows.length} صف)`
      });
    } catch (err: any) {
      setMessages((prev) => [
        ...prev,
        {
          id: `err_${Date.now()}`,
          role: 'assistant',
          text: `تعذر قراءة ملف Excel: ${err?.message || 'تأكد من صيغة الملف.'}`,
          timestamp: new Date().toISOString()
        }
      ]);
    }
  };

  // Inline edits inside a pending message card
  const updatePendingOp = (msgId: string, opId: string, patch: Partial<AiParsedOperation>) => {
    setMessages((prev) =>
      prev.map((m) => {
        if (m.id !== msgId || !m.pendingOperations) return m;
        return {
          ...m,
          pendingOperations: m.pendingOperations.map((op) =>
            op.id === opId ? { ...op, ...patch } : op
          )
        };
      })
    );
  };

  const removePendingOp = (msgId: string, opId: string) => {
    setMessages((prev) =>
      prev.map((m) => {
        if (m.id !== msgId || !m.pendingOperations) return m;
        return {
          ...m,
          pendingOperations: m.pendingOperations.filter((op) => op.id !== opId)
        };
      })
    );
  };

  const convertDuplicateToUpdate = (msgId: string, op: AiParsedOperation) => {
    if (!op.matchedProduct) return;
    const mp = op.matchedProduct;
    updatePendingOp(msgId, op.id, {
      action: 'update' as AiOperationAction,
      item_key: mp.item_key,
      name_ar: mp.name_ar,
      name_en: op.name_en || mp.name_en || null,
      status: 'ready',
      warning: 'تم تحويل العملية إلى تعديل على الصنف الموجود.',
      selected: true
    });
  };

  const assignSuggestion = (msgId: string, opId: string, itemKey: string, suggestions?: AiProductSnapshot[]) => {
    const chosen = (suggestions || []).find((s) => s.item_key === itemKey);
    if (!chosen) return;
    updatePendingOp(msgId, opId, {
      item_key: chosen.item_key,
      name_ar: chosen.name_ar,
      name_en: chosen.name_en || null,
      matchedProduct: chosen,
      status: 'ready',
      warning: undefined,
      selected: true
    });
  };

  const executePendingInMessage = async (msgId: string, ops: AiParsedOperation[]) => {
    const selected = ops.filter((op) => op.selected && op.status === 'ready');
    if (selected.length === 0) return;

    setExecutingMsgId(msgId);
    try {
      const res = await executeAdminAiOperations({
        operations: selected,
        commandText: 'تأكيد تنفيذ من جدول المراجعة داخل الشات',
        adminRole
      });

      if (Array.isArray(res.savedRows) && res.savedRows.length > 0) {
        applySavedRowsToInventory(res.savedRows);
      }

      if (Array.isArray(res.logs) && res.logs.length > 0) {
        const updatedLogs = await appendAdminAiLogs(res.logs);
        setLogs(updatedLogs);
      }

      const doneIds = new Set(
        (res.results || [])
          .filter((r) => r.status === 'success' || r.status === 'duplicate')
          .map((r) => r.id)
      );

      setMessages((prev) => [
        ...prev.map((m) =>
          m.id === msgId
            ? {
                ...m,
                pendingOperations: (m.pendingOperations || []).filter((op) => !doneIds.has(op.id))
              }
            : m
        ),
        {
          id: `exec_${Date.now()}`,
          role: 'assistant',
          text:
            (res.results || []).every((r) => r.status === 'success')
              ? `تمام! تم تنفيذ ${res.results.length} عملية وحفظها في Supabase وظهرت الآن في الموقع. ✅`
              : 'انتهت محاولة التنفيذ — دي تفاصيل كل عملية:',
          timestamp: new Date().toISOString(),
          executionResults: res.results || []
        }
      ]);
    } catch (err: any) {
      setMessages((prev) => [
        ...prev,
        {
          id: `err_${Date.now()}`,
          role: 'assistant',
          text: `فشل التنفيذ: ${err?.message || 'حاول مرة أخرى.'}`,
          timestamp: new Date().toISOString()
        }
      ]);
    } finally {
      setExecutingMsgId(null);
    }
  };

  const handleRefreshInventory = async () => {
    setIsRefreshing(true);
    try {
      const fresh = await forceReloadRemoteInventory();
      onUpdateMedicines(fresh);
    } finally {
      setIsRefreshing(false);
    }
  };

  const handleNewChat = () => {
    setMessages([]);
    try {
      localStorage.removeItem(CHAT_STORAGE_KEY);
    } catch {}
  };

  return (
    <div className="bg-white border border-[#e0ebf8] rounded-3xl shadow-sm overflow-hidden flex flex-col h-[calc(100vh-195px)] min-h-[560px] max-h-[820px]" dir="rtl">
      {/* Top Chat Header */}
      <div className="bg-[#102a43] text-white px-4 py-3 flex items-center justify-between flex-wrap gap-2.5 border-b border-[#1e40af] shrink-0">
        <div className="flex items-center gap-2.5">
          <div
            className="w-9 h-9 rounded-xl flex items-center justify-center shrink-0 shadow-sm"
            style={{
              backgroundColor: '#0755b8',
              backgroundImage: 'linear-gradient(135deg, #0755b8 0%, #f20c69 100%)'
            }}
          >
            <Bot className="w-5 h-5 text-white" />
          </div>
          <div>
            <h2 className="text-sm sm:text-base font-black leading-tight">
              المساعد الذكي لإدارة المنتجات
            </h2>
            <p className="text-[10px] sm:text-[11px] text-[#bfdbfe]">
              متصل مباشرة بـ Supabase ({medicines.length} صنف) • قل لي ما تريد وسأنفّذه
            </p>
          </div>
        </div>

        <div className="flex items-center gap-1.5 sm:gap-2 flex-wrap">
          {/* Execution Mode Switcher */}
          <div className="flex items-center bg-[#091b2c] p-0.5 rounded-xl border border-[#1e40af] text-[11px] font-bold">
            <button
              type="button"
              onClick={() => setExecMode('auto')}
              className={`flex items-center gap-1 px-2.5 py-1 rounded-lg cursor-pointer transition-all ${
                execMode === 'auto'
                  ? 'bg-[#059669] text-white shadow-xs'
                  : 'text-[#cbd5e1] hover:text-white'
              }`}
              title="ينفّذ الأوامر مباشرة على Supabase فور إرسال الرسالة"
            >
              <Zap className="w-3 h-3" />
              <span>تنفيذ تلقائي</span>
            </button>
            <button
              type="button"
              onClick={() => setExecMode('preview')}
              className={`flex items-center gap-1 px-2.5 py-1 rounded-lg cursor-pointer transition-all ${
                execMode === 'preview'
                  ? 'bg-[#0755b8] text-white shadow-xs'
                  : 'text-[#cbd5e1] hover:text-white'
              }`}
              title="يعرض جدول مراجعة قبل الحفظ"
            >
              <ShieldCheck className="w-3 h-3" />
              <span>معاينة قبل الحفظ</span>
            </button>
          </div>

          <button
            type="button"
            onClick={() => {
              if (imgFetchProgress?.running) {
                stopImgFetchRef.current = true;
              } else {
                void runRealBoxImageFetcher();
              }
            }}
            className={`flex items-center gap-1 px-2.5 py-1.5 rounded-xl text-[11px] font-black cursor-pointer border transition-colors ${
              imgFetchProgress?.running
                ? 'bg-[#dc2626] border-[#f87171] text-white hover:bg-[#b91c1c]'
                : 'bg-[#f20c69] border-[#ff5c9e] text-white hover:bg-[#d8085b]'
            }`}
            title="يبحث ويجلب صور علب الأدوية المصرية الحقيقية تلقائياً ويحفظها في Supabase"
          >
            {imgFetchProgress?.running ? (
              <>
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                <span>إيقاف ({imgFetchProgress.updated})</span>
              </>
            ) : (
              <>
                <ImageIcon className="w-3.5 h-3.5" />
                <span>جلب صور العلب تلقائياً</span>
              </>
            )}
          </button>

          <button
            type="button"
            onClick={() => setShowLogs(!showLogs)}
            className={`flex items-center gap-1 px-2.5 py-1.5 rounded-xl text-[11px] font-bold cursor-pointer border transition-colors ${
              showLogs
                ? 'bg-[#0755b8] border-[#60a5fa] text-white'
                : 'bg-[#1a3f66] border-[#3b82f6] text-white hover:bg-[#235284]'
            }`}
          >
            <History className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">السجل</span>
          </button>

          <button
            type="button"
            onClick={handleRefreshInventory}
            disabled={isRefreshing}
            className="flex items-center gap-1 px-2.5 py-1.5 rounded-xl text-[11px] font-bold bg-[#1a3f66] hover:bg-[#235284] border border-[#3b82f6] text-white cursor-pointer disabled:opacity-60"
            title="مزامنة المخزون من Supabase"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isRefreshing ? 'animate-spin' : ''}`} />
          </button>

          {messages.length > 0 && (
            <button
              type="button"
              onClick={handleNewChat}
              className="flex items-center gap-1 px-2.5 py-1.5 rounded-xl text-[11px] font-bold bg-[#1a3f66] hover:bg-[#235284] border border-[#3b82f6] text-white cursor-pointer"
              title="بدء محادثة جديدة"
            >
              <Plus className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">جديد</span>
            </button>
          )}
        </div>
      </div>

      {/* Main Content Area (Chat + Optional Logs Drawer) */}
      <div className="flex-1 flex min-h-0 overflow-hidden">
        {/* Chat Stream */}
        <div className="flex-1 overflow-y-auto bg-[#f5f9ff] px-3 sm:px-6 py-4 space-y-4">
          {messages.length === 0 ? (
            <div className="h-full flex flex-col items-center justify-center text-center max-w-2xl mx-auto py-4">
              <div
                className="w-14 h-14 rounded-2xl flex items-center justify-center text-white shadow-md mb-3"
                style={{
                  backgroundColor: '#0755b8',
                  backgroundImage: 'linear-gradient(135deg, #102a43 0%, #0755b8 55%, #f20c69 100%)'
                }}
              >
                <Bot className="w-8 h-8" />
              </div>
              <h3 className="text-lg sm:text-xl font-black text-[#102a43]">
                أهلاً بك! تحب نعمل إيه في الصيدلية النهارده؟
              </h3>
              <p className="text-xs sm:text-sm text-[#475569] mt-1 mb-5 max-w-md leading-relaxed">
                كلمني زي شات جي بي تي: أضف أصناف جديدة، عدّل أسعار وكميات وصور، اسأل عن النواقص، أو ارفع ملف Excel.
                {execMode === 'auto'
                  ? ' (وضع التنفيذ التلقائي مفعّل: أي أمر هينفّذ فوراً على Supabase)'
                  : ' (وضع المعاينة مفعّل: هعرض لك جدول مراجعة قبل الحفظ)'}
              </p>

              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5 w-full text-right">
                {STARTER_PROMPTS.map((p) => (
                  <button
                    key={p.title}
                    type="button"
                    onClick={() => {
                      if (p.title === 'جلب صور العلب الحقيقية') {
                        void runRealBoxImageFetcher();
                      } else {
                        sendMessage(p.text);
                      }
                    }}
                    className={`rounded-2xl p-3.5 text-right transition-all cursor-pointer shadow-2xs border ${
                      p.title === 'جلب صور العلب الحقيقية'
                        ? 'bg-[#fff0f6] hover:bg-[#ffe4ef] border-[#f9a8d4] hover:border-[#f20c69]'
                        : 'bg-white hover:bg-[#eff6ff] border-[#dbe8f8] hover:border-[#60a5fa]'
                    }`}
                  >
                    <div className={`text-xs font-black ${p.title === 'جلب صور العلب الحقيقية' ? 'text-[#9d174d]' : 'text-[#102a43]'}`}>{p.title}</div>
                    <div className="text-[11px] text-[#64748b] mt-0.5">{p.subtitle}</div>
                  </button>
                ))}
              </div>
            </div>
          ) : (
            messages.map((msg) => {
              const isUser = msg.role === 'user';
              const readyPending = (msg.pendingOperations || []).filter(
                (o) => o.selected && o.status === 'ready'
              );

              return (
                <div
                  key={msg.id}
                  className={`flex items-start gap-2.5 ${isUser ? 'justify-start' : 'justify-end'}`}
                >
                  {isUser && (
                    <div className="w-8 h-8 rounded-xl bg-[#0755b8] text-white flex items-center justify-center shrink-0 mt-0.5">
                      <User className="w-4 h-4" />
                    </div>
                  )}

                  <div
                    className={`max-w-[92%] sm:max-w-[82%] space-y-2.5 ${
                      isUser ? 'items-start' : 'items-end'
                    }`}
                  >
                    <div
                      className={`rounded-2xl px-4 py-3 text-xs sm:text-sm leading-relaxed shadow-2xs ${
                        isUser
                          ? 'bg-[#0755b8] text-white rounded-tr-sm'
                          : 'bg-white border border-[#dbe8f8] text-[#0f172a] rounded-tl-sm'
                      }`}
                    >
                      {msg.attachmentLabel && (
                        <div className="inline-flex items-center gap-1.5 bg-white/15 border border-white/25 rounded-lg px-2.5 py-1 text-[11px] font-bold mb-2">
                          <FileSpreadsheet className="w-3.5 h-3.5" />
                          <span>{msg.attachmentLabel}</span>
                        </div>
                      )}
                      <p className="whitespace-pre-line font-medium">{msg.text}</p>
                      <div
                        className={`text-[10px] mt-1.5 ${
                          isUser ? 'text-[#bfdbfe]' : 'text-[#94a3b8]'
                        }`}
                      >
                        {formatTime(msg.timestamp)}
                      </div>
                    </div>

                    {/* Blocked safety notice */}
                    {msg.blockedActions && msg.blockedActions.length > 0 && (
                      <div className="bg-[#fff7ed] border border-[#fdba74] rounded-2xl p-3 text-xs text-[#9a3412] space-y-1">
                        <div className="flex items-center gap-1.5 font-black">
                          <Ban className="w-4 h-4" />
                          <span>تم رفض طلب غير مسموح به</span>
                        </div>
                        {msg.blockedActions.map((b, i) => (
                          <p key={i} className="font-medium">{b}</p>
                        ))}
                      </div>
                    )}

                    {/* Query Results Product Cards with Inline Image Save */}
                    {msg.matchedProducts && msg.matchedProducts.length > 0 && (
                      <div className="space-y-2">
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                          {msg.matchedProducts.map((p) => {
                            const imgSrc = safeImageSrc(p.image_data_url);
                            const needsInlineImg = msg.filterMode === 'missing_image' || !imgSrc;
                            const isSavedInline = Boolean(savedInlineKeys[p.item_key]);
                            return (
                              <div
                                key={p.item_key}
                                className="bg-white border border-[#dbe8f8] rounded-xl p-2.5 flex flex-col gap-2 shadow-2xs"
                              >
                                <div className="flex items-center gap-2.5">
                                  <div className="w-11 h-11 rounded-lg bg-[#f8fafc] border border-[#e2e8f0] flex items-center justify-center overflow-hidden shrink-0">
                                    {imgSrc && !brokenImages[p.item_key] ? (
                                      <img
                                        src={imgSrc}
                                        alt={p.name_ar}
                                        className="w-full h-full object-contain"
                                        onError={() =>
                                          setBrokenImages((prev) => ({ ...prev, [p.item_key]: true }))
                                        }
                                      />
                                    ) : (
                                      <ImageIcon className="w-4 h-4 text-[#94a3b8]" />
                                    )}
                                  </div>
                                  <div className="min-w-0 flex-1">
                                    <div className="text-xs font-black text-[#102a43] truncate">
                                      {p.name_ar}
                                    </div>
                                    <div className="flex items-center gap-2 text-[11px] text-[#475569] mt-0.5 font-bold">
                                      <span className="text-[#0755b8]">{p.price} ج.م</span>
                                      <span>•</span>
                                      <span
                                        className={
                                          p.qty1 <= 2 ? 'text-[#be123c]' : 'text-[#047857]'
                                        }
                                      >
                                        {p.qty1} {p.unit1}
                                      </span>
                                    </div>
                                  </div>
                                </div>

                                {needsInlineImg && (
                                  <div className="flex items-center gap-1.5 pt-1 border-t border-[#f1f5f9]">
                                    <a
                                      href={`https://www.google.com/search?tbm=isch&q=${encodeURIComponent(`${p.name_en || p.name_ar} مصر دواء`)}`}
                                      target="_blank"
                                      rel="noopener noreferrer"
                                      className="shrink-0 px-2 py-1 rounded-lg text-[10px] font-black bg-[#f1f5f9] hover:bg-[#e2e8f0] text-[#102a43] border border-[#cbd5e1]"
                                      title="ابحث عن صورة العلبة الحقيقية في جوجل"
                                    >
                                      بحث صور
                                    </a>
                                    <input
                                      type="url"
                                      dir="ltr"
                                      value={inlineImgDrafts[p.item_key] || ''}
                                      onChange={(e) =>
                                        setInlineImgDrafts((prev) => ({
                                          ...prev,
                                          [p.item_key]: e.target.value
                                        }))
                                      }
                                      placeholder="الصق رابط صورة (https://...)"
                                      className="flex-1 min-w-0 bg-[#f8fafc] border border-[#cbd5e1] rounded-lg px-2 py-1 text-[11px] text-[#102a43] outline-none focus:border-[#0755b8]"
                                    />
                                    <button
                                      type="button"
                                      disabled={savingInlineKey === p.item_key}
                                      onClick={() => saveInlineProductImage(p.item_key, p.name_ar)}
                                      className={`shrink-0 px-2.5 py-1 rounded-lg text-[11px] font-black cursor-pointer transition-colors disabled:opacity-60 ${
                                        isSavedInline
                                          ? 'bg-[#10b981] text-white'
                                          : 'bg-[#0755b8] hover:bg-[#05418e] text-white'
                                      }`}
                                    >
                                      {savingInlineKey === p.item_key
                                        ? '...'
                                        : isSavedInline
                                        ? 'تم ✓'
                                        : 'حفظ'}
                                    </button>
                                  </div>
                                )}
                              </div>
                            );
                          })}
                        </div>

                        {msg.filterMode === 'missing_image' && (
                          <div className="flex flex-wrap items-center gap-2">
                            <button
                              type="button"
                              disabled={Boolean(imgFetchProgress?.running)}
                              onClick={() => void runRealBoxImageFetcher()}
                              className="inline-flex items-center gap-1.5 bg-[#f20c69] hover:bg-[#d8085b] text-white text-xs font-black px-3.5 py-2 rounded-xl shadow-xs cursor-pointer disabled:opacity-60"
                            >
                              {imgFetchProgress?.running ? (
                                <>
                                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                  <span>جاري جلب صور العلب ({imgFetchProgress.done}/{imgFetchProgress.total})</span>
                                </>
                              ) : (
                                <>
                                  <ImageIcon className="w-3.5 h-3.5" />
                                  <span>جلب صور العلب الحقيقية تلقائياً</span>
                                </>
                              )}
                            </button>

                            <button
                              type="button"
                              disabled={isAutoAssigningImages}
                              onClick={runAutoAssignImages}
                              className="inline-flex items-center gap-1.5 bg-white hover:bg-[#f1f5f9] text-[#334155] border border-[#cbd5e1] text-[11px] font-bold px-3 py-2 rounded-xl cursor-pointer disabled:opacity-60"
                            >
                              {isAutoAssigningImages ? (
                                <>
                                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                  <span>جاري الحفظ...</span>
                                </>
                              ) : (
                                <>
                                  <Zap className="w-3.5 h-3.5" />
                                  <span>ملء الفارغ بصور عامة مؤقتة</span>
                                </>
                              )}
                            </button>
                          </div>
                        )}
                      </div>
                    )}

                    {/* Execution Results inside Chat */}
                    {msg.executionResults && msg.executionResults.length > 0 && (
                      <div className="space-y-1.5">
                        {msg.executionResults.map((res, idx) => (
                          <div
                            key={res.id || idx}
                            className={`flex items-start gap-2 rounded-xl px-3 py-2 text-xs font-bold border ${
                              res.status === 'success'
                                ? 'bg-[#f0fdf4] border-[#bbf7d0] text-[#166534]'
                                : res.status === 'duplicate'
                                ? 'bg-[#fffbeb] border-[#fde68a] text-[#92400e]'
                                : 'bg-[#fff1f2] border-[#fecdd3] text-[#9f1239]'
                            }`}
                          >
                            {res.status === 'success' ? (
                              <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
                            ) : res.status === 'duplicate' ? (
                              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                            ) : (
                              <XCircle className="w-4 h-4 shrink-0 mt-0.5" />
                            )}
                            <span>{res.message}</span>
                          </div>
                        ))}
                      </div>
                    )}

                    {/* Inline Review Table inside Chat Bubble */}
                    {msg.pendingOperations && msg.pendingOperations.length > 0 && (
                      <div className="bg-white border-2 border-[#0755b8] rounded-2xl overflow-hidden shadow-sm">
                        <div className="bg-[#eff6ff] px-3.5 py-2.5 border-b border-[#bfdbfe] flex items-center justify-between flex-wrap gap-2">
                          <span className="text-xs font-black text-[#102a43]">
                            مراجعة قبل الحفظ ({readyPending.length} جاهز)
                          </span>
                          <div className="flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() =>
                                setMessages((prev) =>
                                  prev.map((m) =>
                                    m.id === msg.id ? { ...m, pendingOperations: [] } : m
                                  )
                                )
                              }
                              className="text-[11px] font-bold bg-white border border-[#cbd5e1] text-[#475569] hover:bg-[#f1f5f9] px-2.5 py-1 rounded-lg cursor-pointer"
                            >
                              إلغاء
                            </button>
                            <button
                              type="button"
                              disabled={executingMsgId === msg.id || readyPending.length === 0}
                              onClick={() => executePendingInMessage(msg.id, msg.pendingOperations || [])}
                              className="flex items-center gap-1 text-[11px] font-black bg-[#f20c69] hover:bg-[#d8085b] text-white px-3 py-1 rounded-lg cursor-pointer disabled:opacity-50"
                            >
                              {executingMsgId === msg.id ? (
                                <>
                                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                  <span>جاري الحفظ...</span>
                                </>
                              ) : (
                                <>
                                  <CheckCircle2 className="w-3.5 h-3.5" />
                                  <span>نفّذ الآن ({readyPending.length})</span>
                                </>
                              )}
                            </button>
                          </div>
                        </div>

                        <div className="divide-y divide-[#e2e8f0] max-h-[300px] overflow-y-auto">
                          {msg.pendingOperations.map((op) => {
                            const badge = ACTION_LABELS[op.action] || ACTION_LABELS.update;
                            const imgPreview = safeImageSrc(op.image_url);
                            return (
                              <div
                                key={op.id}
                                className={`p-3 space-y-2 text-xs ${
                                  op.status === 'duplicate'
                                    ? 'bg-[#fffbeb]'
                                    : op.status === 'not_found'
                                    ? 'bg-[#fff1f2]'
                                    : 'bg-white'
                                }`}
                              >
                                <div className="flex items-center justify-between gap-2">
                                  <div className="flex items-center gap-2 min-w-0">
                                    <button
                                      type="button"
                                      disabled={op.status !== 'ready'}
                                      onClick={() =>
                                        updatePendingOp(msg.id, op.id, { selected: !op.selected })
                                      }
                                      className="text-[#0755b8] disabled:text-[#94a3b8] cursor-pointer shrink-0"
                                    >
                                      {op.selected ? (
                                        <CheckSquare className="w-4 h-4" />
                                      ) : (
                                        <Square className="w-4 h-4" />
                                      )}
                                    </button>
                                    <span
                                      className={`px-2 py-0.5 rounded-md border font-bold text-[10px] shrink-0 ${badge.bg} ${badge.text} ${badge.border}`}
                                    >
                                      {badge.label}
                                    </span>
                                    <input
                                      type="text"
                                      value={op.name_ar}
                                      onChange={(e) =>
                                        updatePendingOp(msg.id, op.id, { name_ar: e.target.value })
                                      }
                                      className="font-bold text-[#0f172a] bg-transparent border-b border-transparent focus:border-[#0755b8] outline-none min-w-0 flex-1"
                                    />
                                  </div>
                                  <button
                                    type="button"
                                    onClick={() => removePendingOp(msg.id, op.id)}
                                    className="text-[#94a3b8] hover:text-[#be123c] cursor-pointer shrink-0"
                                    title="إزالة"
                                  >
                                    <Trash2 className="w-3.5 h-3.5" />
                                  </button>
                                </div>

                                <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                                  <label className="block">
                                    <span className="text-[10px] text-[#64748b] block">
                                      السعر {op.matchedProduct && op.action !== 'add' ? `(كان ${op.matchedProduct.price})` : '(ج.م)'}
                                    </span>
                                    <input
                                      type="number"
                                      min="0"
                                      step="0.5"
                                      value={op.price === null || op.price === undefined ? '' : op.price}
                                      onChange={(e) =>
                                        updatePendingOp(msg.id, op.id, {
                                          price: e.target.value === '' ? null : Number(e.target.value)
                                        })
                                      }
                                      placeholder="-"
                                      className="w-full border border-[#cbd5e1] rounded-lg px-2 py-1 text-xs font-bold bg-white"
                                      dir="ltr"
                                    />
                                  </label>

                                  <label className="block">
                                    <span className="text-[10px] text-[#64748b] block">
                                      الكمية {op.matchedProduct && op.action !== 'add' ? `(كان ${op.matchedProduct.qty1})` : `(${op.unit1 || 'علبة'})`}
                                    </span>
                                    <input
                                      type="number"
                                      min="0"
                                      step="1"
                                      value={op.qty1 === null || op.qty1 === undefined ? '' : op.qty1}
                                      onChange={(e) =>
                                        updatePendingOp(msg.id, op.id, {
                                          qty1: e.target.value === '' ? null : Math.round(Number(e.target.value))
                                        })
                                      }
                                      placeholder="-"
                                      className="w-full border border-[#cbd5e1] rounded-lg px-2 py-1 text-xs font-bold bg-white"
                                      dir="ltr"
                                    />
                                  </label>

                                  <label className="block col-span-2 sm:col-span-1">
                                    <span className="text-[10px] text-[#64748b] block">رابط الصورة</span>
                                    <div className="flex items-center gap-1.5">
                                      {imgPreview && !brokenImages[op.id] && (
                                        <img
                                          src={imgPreview}
                                          alt=""
                                          className="w-6 h-6 rounded object-contain border border-[#cbd5e1] shrink-0"
                                          onError={() =>
                                            setBrokenImages((prev) => ({ ...prev, [op.id]: true }))
                                          }
                                        />
                                      )}
                                      <input
                                        type="url"
                                        value={op.image_url || ''}
                                        onChange={(e) =>
                                          updatePendingOp(msg.id, op.id, {
                                            image_url: e.target.value || null
                                          })
                                        }
                                        placeholder="https://..."
                                        className="w-full border border-[#cbd5e1] rounded-lg px-2 py-1 text-[11px] bg-white"
                                        dir="ltr"
                                      />
                                    </div>
                                  </label>
                                </div>

                                {op.warning && (
                                  <p
                                    className={`text-[11px] font-bold ${
                                      op.status === 'duplicate' ? 'text-[#92400e]' : 'text-[#9f1239]'
                                    }`}
                                  >
                                    {op.warning}
                                  </p>
                                )}

                                {op.status === 'duplicate' && op.matchedProduct && (
                                  <button
                                    type="button"
                                    onClick={() => convertDuplicateToUpdate(msg.id, op)}
                                    className="inline-flex items-center gap-1 text-[10px] font-bold bg-[#0755b8] text-white px-2.5 py-1 rounded-lg cursor-pointer"
                                  >
                                    <ArrowLeftRight className="w-3 h-3" />
                                    <span>تحويل إلى تعديل</span>
                                  </button>
                                )}

                                {op.status === 'not_found' && op.suggestions && op.suggestions.length > 0 && (
                                  <select
                                    defaultValue=""
                                    onChange={(e) =>
                                      assignSuggestion(msg.id, op.id, e.target.value, op.suggestions)
                                    }
                                    className="w-full border border-[#fda4af] bg-white rounded-lg px-2 py-1 text-[11px] font-bold"
                                  >
                                    <option value="">اختر الصنف المطابق...</option>
                                    {op.suggestions.map((s) => (
                                      <option key={s.item_key} value={s.item_key}>
                                        {s.name_ar} ({s.price} ج.م)
                                      </option>
                                    ))}
                                  </select>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    )}
                  </div>

                  {!isUser && (
                    <div
                      className="w-8 h-8 rounded-xl text-white flex items-center justify-center shrink-0 mt-0.5 shadow-2xs"
                      style={{
                        backgroundColor: '#102a43',
                        backgroundImage: 'linear-gradient(135deg, #102a43 0%, #f20c69 100%)'
                      }}
                    >
                      <Bot className="w-4 h-4" />
                    </div>
                  )}
                </div>
              );
            })
          )}

          {/* Live Real Medicine Box Image Fetch Progress & Thumbnail Preview */}
          {imgFetchProgress && (
            <div className="bg-white border-2 border-[#f20c69] rounded-2xl p-3.5 shadow-sm space-y-2.5">
              <div className="flex items-center justify-between flex-wrap gap-2">
                <div className="flex items-center gap-2">
                  {imgFetchProgress.running ? (
                    <Loader2 className="w-4 h-4 text-[#f20c69] animate-spin shrink-0" />
                  ) : (
                    <CheckCircle2 className="w-4 h-4 text-[#059669] shrink-0" />
                  )}
                  <span className="text-xs font-black text-[#102a43]">
                    {imgFetchProgress.running
                      ? `جاري جلب وحفظ صور العلب الحقيقية: ${imgFetchProgress.done} / ${imgFetchProgress.total}`
                      : `انتهى الفحص: ${imgFetchProgress.done} / ${imgFetchProgress.total}`}
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  {imgFetchProgress.running ? (
                    <button
                      type="button"
                      onClick={() => {
                        stopImgFetchRef.current = true;
                      }}
                      className="text-[11px] font-black bg-[#fee2e2] hover:bg-[#fecaca] text-[#991b1b] border border-[#fca5a5] px-2.5 py-1 rounded-lg cursor-pointer"
                    >
                      إيقاف مؤقت
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setImgFetchProgress(null)}
                      className="text-[11px] font-bold bg-[#f1f5f9] hover:bg-[#e2e8f0] text-[#475569] px-2 py-1 rounded-lg cursor-pointer"
                    >
                      إخفاء
                    </button>
                  )}
                </div>
              </div>

              <div className="w-full h-2.5 bg-[#f1f5f9] rounded-full overflow-hidden">
                <div
                  className="h-full transition-all duration-300"
                  style={{
                    width: `${Math.min(100, Math.round((imgFetchProgress.done / Math.max(1, imgFetchProgress.total)) * 100))}%`,
                    backgroundImage: 'linear-gradient(90deg, #0755b8 0%, #f20c69 100%)'
                  }}
                />
              </div>

              <div className="flex items-center gap-3 text-[11px] font-bold flex-wrap">
                <span className="text-[#047857]">✅ تم حفظ {imgFetchProgress.updated} صورة حقيقية</span>
                <span className="text-[#92400e]">⏭️ تخطي غير مطابق: {imgFetchProgress.skipped}</span>
                {imgFetchProgress.failed > 0 && (
                  <span className="text-[#be123c]">⚠️ تعذر: {imgFetchProgress.failed}</span>
                )}
              </div>

              {imgFetchProgress.recentThumbs.length > 0 && (
                <div className="pt-1.5 border-t border-[#f1f5f9]">
                  <div className="text-[10px] font-bold text-[#64748b] mb-1.5">
                    أحدث صور العلب التي تم حفظها مباشرة في Supabase:
                  </div>
                  <div className="flex items-center gap-2 overflow-x-auto pb-1">
                    {imgFetchProgress.recentThumbs.map((t) => (
                      <div
                        key={t.key}
                        className="w-16 shrink-0 bg-[#f8fafc] border border-[#dbe8f8] rounded-xl p-1 text-center"
                        title={t.name}
                      >
                        <img
                          src={t.url}
                          alt={t.name}
                          className="w-full h-12 object-contain rounded-lg bg-white"
                        />
                        <div className="text-[9px] font-bold text-[#102a43] truncate mt-0.5">
                          {t.name}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Typing / Working Indicator */}
          {isSending && (
            <div className="flex items-start gap-2.5 justify-end">
              <div className="bg-white border border-[#dbe8f8] rounded-2xl rounded-tl-sm px-4 py-3 text-xs font-bold text-[#0755b8] flex items-center gap-2 shadow-2xs">
                <Loader2 className="w-4 h-4 animate-spin" />
                <span>
                  {execMode === 'auto' ? 'جاري الفهم والتنفيذ على Supabase...' : 'جاري التفكير ومطابقة المخزون...'}
                </span>
              </div>
              <div
                className="w-8 h-8 rounded-xl text-white flex items-center justify-center shrink-0"
                style={{
                  backgroundColor: '#102a43',
                  backgroundImage: 'linear-gradient(135deg, #102a43 0%, #f20c69 100%)'
                }}
              >
                <Bot className="w-4 h-4" />
              </div>
            </div>
          )}

          <div ref={chatEndRef} />
        </div>

        {/* Collapsible Operation Logs Side Panel */}
        {showLogs && (
          <aside className="w-72 sm:w-80 border-r border-[#dbe8f8] bg-white flex flex-col shrink-0 hidden md:flex">
            <div className="p-3 border-b border-[#e2e8f0] flex items-center justify-between">
              <span className="text-xs font-black text-[#102a43] flex items-center gap-1.5">
                <History className="w-4 h-4 text-[#0755b8]" />
                <span>سجل العمليات ({logs.length})</span>
              </span>
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={loadLogs}
                  className="p-1 text-[#64748b] hover:text-[#0755b8] cursor-pointer"
                  title="تحديث"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${loadingLogs ? 'animate-spin' : ''}`} />
                </button>
                <button
                  type="button"
                  onClick={() => setShowLogs(false)}
                  className="p-1 text-[#64748b] hover:text-[#be123c] cursor-pointer"
                  title="إغلاق"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
            <div className="flex-1 overflow-y-auto divide-y divide-[#f1f5f9]">
              {logs.length === 0 ? (
                <p className="p-4 text-center text-[11px] text-[#64748b]">لا توجد عمليات مسجلة بعد.</p>
              ) : (
                logs.map((l) => (
                  <div key={l.id} className="p-3 space-y-1 text-[11px]">
                    <div className="flex items-center justify-between gap-1">
                      <span
                        className={`px-1.5 py-0.5 rounded font-bold text-[10px] ${
                          l.status === 'success'
                            ? 'bg-emerald-100 text-emerald-800'
                            : l.status === 'duplicate'
                            ? 'bg-amber-100 text-amber-800'
                            : 'bg-rose-100 text-rose-800'
                        }`}
                      >
                        {l.status === 'success' ? 'تم' : l.status === 'duplicate' ? 'مكرر' : l.status === 'blocked' ? 'محظور' : 'خطأ'}
                      </span>
                      <span className="text-[10px] text-[#94a3b8]">{formatLogDate(l.timestamp)}</span>
                    </div>
                    <p className="font-bold text-[#0f172a]">{l.productName}</p>
                    <p className="text-[#475569] leading-snug">{l.summary}</p>
                  </div>
                ))
              )}
            </div>
          </aside>
        )}
      </div>

      {/* Mobile Logs Modal */}
      {showLogs && (
        <div className="md:hidden fixed inset-0 z-50 bg-[#071b2a]/70 flex items-end p-2" onClick={() => setShowLogs(false)}>
          <div className="bg-white w-full max-h-[70vh] rounded-2xl overflow-hidden flex flex-col" onClick={(e) => e.stopPropagation()}>
            <div className="p-3.5 border-b border-[#e2e8f0] flex items-center justify-between">
              <span className="text-sm font-black text-[#102a43]">سجل العمليات ({logs.length})</span>
              <button type="button" onClick={() => setShowLogs(false)} className="p-1 text-[#64748b] cursor-pointer">
                <X className="w-5 h-5" />
              </button>
            </div>
            <div className="flex-1 overflow-y-auto divide-y divide-[#f1f5f9]">
              {logs.length === 0 ? (
                <p className="p-6 text-center text-xs text-[#64748b]">لا توجد عمليات مسجلة بعد.</p>
              ) : (
                logs.map((l) => (
                  <div key={l.id} className="p-3.5 space-y-1 text-xs">
                    <div className="flex items-center justify-between">
                      <span className="font-black text-[#0f172a]">{l.productName}</span>
                      <span className="text-[10px] text-[#94a3b8]">{formatLogDate(l.timestamp)}</span>
                    </div>
                    <p className="text-[#475569]">{l.summary}</p>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}

      {/* Bottom ChatGPT-style Composer */}
      <div className="bg-white border-t border-[#e2e8f0] p-3 sm:p-4 shrink-0">
        <div className="flex items-end gap-2 bg-[#f8fafc] border-2 border-[#cbd5e1] focus-within:border-[#0755b8] focus-within:bg-white rounded-2xl px-2.5 py-2 transition-all">
          <input
            ref={fileInputRef}
            type="file"
            accept=".xlsx,.xls,.csv"
            onChange={handleExcelUpload}
            className="hidden"
          />
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            disabled={isSending}
            className="w-9 h-9 rounded-xl bg-[#ecfdf5] hover:bg-[#d1fae5] text-[#047857] flex items-center justify-center shrink-0 cursor-pointer transition-colors disabled:opacity-50"
            title="رفع ملف Excel لإضافة المنتجات"
          >
            <FileSpreadsheet className="w-4 h-4" />
          </button>

          <textarea
            ref={textareaRef}
            value={inputText}
            onChange={(e) => setInputText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                sendMessage();
              }
            }}
            rows={1}
            placeholder="اكتب أمرك أو سؤالك هنا... (مثال: أضف بانادول إكسترا بسعر 45 وكمية 20)"
            className="flex-1 bg-transparent outline-none text-xs sm:text-sm text-[#0f172a] placeholder:text-[#94a3b8] resize-none max-h-28 py-1.5 leading-relaxed"
          />

          <button
            type="button"
            onClick={() => sendMessage()}
            disabled={isSending || !inputText.trim()}
            className="w-9 h-9 rounded-xl bg-[#0755b8] hover:bg-[#06479b] text-white flex items-center justify-center shrink-0 cursor-pointer transition-all disabled:opacity-40 shadow-xs"
            title="إرسال"
          >
            {isSending ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
          </button>
        </div>

        <div className="flex items-center justify-between mt-1.5 px-1 text-[10px] text-[#64748b] flex-wrap gap-1">
          <span>
            {execMode === 'auto'
              ? '⚡ وضع التنفيذ التلقائي: أي أمر يُحفظ فوراً في Supabase • غير مسموح بالحذف أو تعديل الإعدادات'
              : '🛡️ وضع المعاينة: يعرض جدول مراجعة قبل الحفظ • اكتب «نفذ» أو اضغط «نفّذ الآن» للاعتماد'}
          </span>
          {onPreviewCustomerStore && (
            <button
              type="button"
              onClick={onPreviewCustomerStore}
              className="text-[#0755b8] font-bold hover:underline cursor-pointer"
            >
              معاينة المتجر العام
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
