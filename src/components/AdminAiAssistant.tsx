import React, { useState, useEffect, useRef } from 'react';
import * as XLSX from 'xlsx';
import {
  Medicine,
  AdminRole,
  AiParsedOperation,
  AiOperationLog,
  AiExecutionResult,
  AiProductSnapshot,
  AiOperationAction
} from '../types';
import {
  parseAdminAiCommand,
  executeAdminAiOperations,
  fetchAdminAiLogs,
  appendAdminAiLogs,
  mapRawMedicine,
  saveLocalInventory,
  forceReloadRemoteInventory
} from '../services/api';
import {
  Sparkles,
  Send,
  FileSpreadsheet,
  CheckCircle2,
  AlertTriangle,
  XCircle,
  ShieldCheck,
  Loader2,
  RefreshCw,
  Image as ImageIcon,
  History,
  Ban,
  ArrowLeftRight,
  Trash2,
  CheckSquare,
  Square
} from 'lucide-react';

interface AdminAiAssistantProps {
  medicines: Medicine[];
  onUpdateMedicines: (updated: Medicine[]) => void;
  adminRole?: AdminRole;
  onPreviewCustomerStore?: () => void;
}

const ACTION_LABELS: Record<string, { label: string; bg: string; text: string; border: string }> = {
  add: { label: 'إضافة جديد', bg: 'bg-emerald-50', text: 'text-emerald-800', border: 'border-emerald-200' },
  update_price: { label: 'تعديل السعر', bg: 'bg-blue-50', text: 'text-blue-800', border: 'border-blue-200' },
  update_qty: { label: 'تعديل الكمية', bg: 'bg-indigo-50', text: 'text-indigo-800', border: 'border-indigo-200' },
  update_image: { label: 'تحديث الصورة', bg: 'bg-purple-50', text: 'text-purple-800', border: 'border-purple-200' },
  update: { label: 'تعديل بيانات', bg: 'bg-sky-50', text: 'text-sky-800', border: 'border-sky-200' },
  blocked: { label: 'عملية محظورة', bg: 'bg-rose-50', text: 'text-rose-800', border: 'border-rose-200' }
};

const QUICK_EXAMPLES: Array<{ title: string; text: string }> = [
  {
    title: 'إضافة صنف جديد',
    text: 'أضف صنفاً جديداً باسم بانادول إكسترا، سعر البيع 45 جنيهاً، الكمية 20 علبة'
  },
  {
    title: 'تغيير سعر منتج',
    text: 'غيّر سعر دواء تجريبي إلى 60 جنيهاً'
  },
  {
    title: 'تعديل كمية صنف',
    text: 'عدّل كمية دواء تجريبي إلى 50 علبة'
  },
  {
    title: 'إضافة رابط صورة',
    text: 'أضف صورة لمنتج دواء تجريبي باستخدام الرابط: https://images.unsplash.com/photo-1584308666744-24d5c474f2ae?w=500'
  },
  {
    title: 'قائمة منتجات متعددة',
    text: 'أضف المنتجات التالية:\n1- فيتامين د 1000 وحدة، السعر 95 جنيه، الكمية 15 علبة\n2- كالسيوم د3، السعر 80 جنيه، الكمية 12 علبة'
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

function formatLogTime(iso: string): string {
  try {
    return new Date(iso).toLocaleString('ar-EG', {
      year: 'numeric',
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
  const [commandText, setCommandText] = useState('');
  const [isParsing, setIsParsing] = useState(false);
  const [isExecuting, setIsExecuting] = useState(false);
  const [isRefreshingCatalog, setIsRefreshingCatalog] = useState(false);
  const [excelFileName, setExcelFileName] = useState<string>('');
  const [excelRowCount, setExcelRowCount] = useState<number>(0);

  const [parseSummary, setParseSummary] = useState('');
  const [lastCommandText, setLastCommandText] = useState('');
  const [previewOps, setPreviewOps] = useState<AiParsedOperation[]>([]);
  const [blockedActions, setBlockedActions] = useState<string[]>([]);
  const [errorMsg, setErrorMsg] = useState('');
  const [executionResults, setExecutionResults] = useState<AiExecutionResult[]>([]);

  const [logs, setLogs] = useState<AiOperationLog[]>([]);
  const [loadingLogs, setLoadingLogs] = useState(false);
  const [brokenImages, setBrokenImages] = useState<Record<string, boolean>>({});
  const fileInputRef = useRef<HTMLInputElement>(null);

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
    loadLogs();
  }, [adminRole]);

  const handleAnalyzeCommand = async (
    override?: { command?: string; items?: Record<string, any>[]; source?: 'text' | 'list' | 'excel' }
  ) => {
    const text = override?.command !== undefined ? override.command : commandText.trim();
    const items = override?.items;
    const source = override?.source || (text.includes('\n') ? 'list' : 'text');

    if (!text && (!items || items.length === 0)) {
      setErrorMsg('يرجى كتابة أمر باللغة العربية أو لصق قائمة منتجات أو رفع ملف Excel.');
      return;
    }

    setErrorMsg('');
    setExecutionResults([]);
    setBlockedActions([]);
    setParseSummary('');
    setPreviewOps([]);
    setIsParsing(true);

    try {
      const res = await parseAdminAiCommand({
        command: text,
        items,
        source,
        adminRole
      });

      setParseSummary(res.summary || '');
      setPreviewOps(res.operations || []);
      setBlockedActions(res.blockedActions || []);
      setLastCommandText(
        items && items.length > 0
          ? `ملف Excel: ${excelFileName || 'قائمة'} (${items.length} صف)${text ? ` — ${text}` : ''}`
          : text
      );

      if (res.blockedActions && res.blockedActions.length > 0) {
        const refreshedLogs = await fetchAdminAiLogs(adminRole);
        setLogs(refreshedLogs);
      }

      if ((res.operations || []).length === 0 && (res.blockedActions || []).length === 0) {
        setErrorMsg('لم يتمكن المساعد من استخراج أي عملية واضحة. حاول كتابة اسم المنتج والسعر أو الكمية بشكل أوضح.');
      }
    } catch (err: any) {
      setErrorMsg(err?.message || 'حدث خطأ أثناء تحليل الأمر. تأكد من الاتصال وحاول مجدداً.');
    } finally {
      setIsParsing(false);
    }
  };

  const handleExcelUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    e.target.value = '';

    if (file.size > 5 * 1024 * 1024) {
      setErrorMsg('حجم ملف Excel كبير جداً (الحد الأقصى 5 ميجابايت).');
      return;
    }

    setErrorMsg('');
    try {
      const buffer = await file.arrayBuffer();
      const workbook = XLSX.read(buffer, { type: 'array' });
      const firstSheet = workbook.SheetNames[0];
      if (!firstSheet) {
        setErrorMsg('ملف Excel لا يحتوي على أي ورقة بيانات.');
        return;
      }
      const rows = XLSX.utils.sheet_to_json<Record<string, any>>(workbook.Sheets[firstSheet], {
        defval: ''
      });
      const nonEmptyRows = rows
        .filter((row) => Object.values(row).some((v) => String(v ?? '').trim().length > 0))
        .slice(0, 100);

      if (nonEmptyRows.length === 0) {
        setErrorMsg('ملف Excel فارغ أو لا يحتوي على صفوف صالحة.');
        return;
      }

      setExcelFileName(file.name);
      setExcelRowCount(nonEmptyRows.length);
      await handleAnalyzeCommand({
        command: commandText.trim(),
        items: nonEmptyRows,
        source: 'excel'
      });
    } catch (err: any) {
      setErrorMsg(err?.message || 'تعذر قراءة ملف Excel. تأكد من صيغة الملف (.xlsx / .xls / .csv).');
    }
  };

  const updatePreviewOp = (id: string, patch: Partial<AiParsedOperation>) => {
    setPreviewOps((prev) =>
      prev.map((op) => (op.id === id ? { ...op, ...patch } : op))
    );
  };

  const removePreviewOp = (id: string) => {
    setPreviewOps((prev) => prev.filter((op) => op.id !== id));
  };

  const convertDuplicateToUpdate = (op: AiParsedOperation) => {
    if (!op.matchedProduct) return;
    const mp = op.matchedProduct;
    updatePreviewOp(op.id, {
      action: 'update' as AiOperationAction,
      item_key: mp.item_key,
      name_ar: mp.name_ar,
      name_en: op.name_en || mp.name_en || null,
      status: 'ready',
      warning: 'تم تحويل العملية من «إضافة» إلى «تعديل» على المنتج الموجود.',
      selected: true
    });
  };

  const assignSuggestionToOp = (opId: string, itemKey: string) => {
    setPreviewOps((prev) =>
      prev.map((op) => {
        if (op.id !== opId) return op;
        const chosen: AiProductSnapshot | undefined = (op.suggestions || []).find(
          (s) => s.item_key === itemKey
        );
        if (!chosen) return op;
        return {
          ...op,
          item_key: chosen.item_key,
          name_ar: chosen.name_ar,
          name_en: op.name_en || chosen.name_en || null,
          matchedProduct: chosen,
          status: 'ready',
          warning: undefined,
          selected: true
        };
      })
    );
  };

  const selectedOps = previewOps.filter((op) => op.selected && op.status === 'ready');
  const duplicateCount = previewOps.filter((op) => op.status === 'duplicate').length;
  const notFoundCount = previewOps.filter((op) => op.status === 'not_found').length;

  const toggleSelectAllReady = () => {
    const readyOps = previewOps.filter((op) => op.status === 'ready');
    const allSelected = readyOps.length > 0 && readyOps.every((op) => op.selected);
    setPreviewOps((prev) =>
      prev.map((op) =>
        op.status === 'ready' ? { ...op, selected: !allSelected } : op
      )
    );
  };

  const handleConfirmExecute = async () => {
    if (selectedOps.length === 0) {
      setErrorMsg('يرجى تحديد عملية واحدة جاهزة على الأقل قبل الاعتماد.');
      return;
    }

    setIsExecuting(true);
    setErrorMsg('');
    setExecutionResults([]);

    try {
      const res = await executeAdminAiOperations({
        operations: selectedOps,
        commandText: lastCommandText,
        adminRole
      });

      setExecutionResults(res.results || []);

      // Persist logs to localStorage + Firestore
      if (Array.isArray(res.logs) && res.logs.length > 0) {
        const updatedLogs = await appendAdminAiLogs(res.logs);
        setLogs(updatedLogs);
      }

      // Immediately sync saved Supabase rows into Admin & Customer storefront state
      if (Array.isArray(res.savedRows) && res.savedRows.length > 0) {
        let nextList = [...medicines];
        for (const item of res.savedRows) {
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
      }

      // Remove successfully executed rows from the review table
      const doneIds = new Set(
        (res.results || [])
          .filter((r) => r.status === 'success' || r.status === 'duplicate')
          .map((r) => r.id)
      );
      setPreviewOps((prev) => prev.filter((op) => !doneIds.has(op.id)));

      if ((res.results || []).every((r) => r.status === 'success')) {
        setCommandText('');
        setExcelFileName('');
        setExcelRowCount(0);
      }
    } catch (err: any) {
      setErrorMsg(err?.message || 'فشل تنفيذ العمليات على قاعدة البيانات.');
    } finally {
      setIsExecuting(false);
    }
  };

  const handleRefreshFromSupabase = async () => {
    setIsRefreshingCatalog(true);
    setErrorMsg('');
    try {
      const fresh = await forceReloadRemoteInventory();
      onUpdateMedicines(fresh);
    } catch (err: any) {
      setErrorMsg(err?.message || 'تعذر تحديث البيانات من Supabase.');
    } finally {
      setIsRefreshingCatalog(false);
    }
  };

  return (
    <div className="space-y-6" dir="rtl">
      {/* Header & Security Notice */}
      <div className="bg-white border border-[#e0ebf8] rounded-3xl p-5 sm:p-7 shadow-sm">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="flex items-start gap-3">
            <div
              className="w-12 h-12 rounded-2xl flex items-center justify-center text-white shadow-md shrink-0"
              style={{
                backgroundColor: '#0755b8',
                backgroundImage: 'linear-gradient(135deg, #102a43 0%, #0755b8 55%, #f20c69 100%)'
              }}
            >
              <Sparkles className="w-6 h-6 text-white" />
            </div>
            <div>
              <h2 className="text-lg sm:text-xl font-black text-[#102a43]">
                المساعد الذكي لإدارة المنتجات
              </h2>
              <p className="text-xs sm:text-sm text-[#475569] mt-0.5 leading-relaxed">
                اكتب أوامرك بالعربية أو ارفع ملف Excel لإضافة الأصناف وتعديل الأسعار والكميات وروابط الصور مباشرة في جدول المنتجات الحالي (Supabase)، مع مراجعة إلزامية قبل الحفظ.
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 flex-wrap">
            <button
              type="button"
              onClick={handleRefreshFromSupabase}
              disabled={isRefreshingCatalog}
              className="flex items-center gap-1.5 bg-[#eff6ff] hover:bg-[#dbeafe] text-[#0755b8] border border-[#bfdbfe] px-3.5 py-2 rounded-xl text-xs font-bold cursor-pointer transition-colors disabled:opacity-60"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isRefreshingCatalog ? 'animate-spin' : ''}`} />
              <span>مزامنة المخزون ({medicines.length})</span>
            </button>
            {onPreviewCustomerStore && (
              <button
                type="button"
                onClick={onPreviewCustomerStore}
                className="flex items-center gap-1.5 bg-[#f8fafc] hover:bg-[#e2e8f0] text-[#0f172a] border border-[#cbd5e1] px-3.5 py-2 rounded-xl text-xs font-bold cursor-pointer transition-colors"
              >
                <span>معاينة المتجر العام</span>
              </button>
            )}
          </div>
        </div>

        <div className="mt-4 grid grid-cols-1 sm:grid-cols-3 gap-2.5 text-[11px] sm:text-xs">
          <div className="flex items-center gap-2 bg-[#f0fdf4] border border-[#bbf7d0] text-[#166534] rounded-xl px-3 py-2 font-bold">
            <ShieldCheck className="w-4 h-4 shrink-0" />
            <span>مرتبط مباشرة بـ Supabase (pharmacy_inventory)</span>
          </div>
          <div className="flex items-center gap-2 bg-[#eff6ff] border border-[#bfdbfe] text-[#1e40af] rounded-xl px-3 py-2 font-bold">
            <CheckCircle2 className="w-4 h-4 shrink-0" />
            <span>منع تكرار الأصناف ومعاينة إلزامية قبل الحفظ</span>
          </div>
          <div className="flex items-center gap-2 bg-[#fff1f2] border border-[#fecdd3] text-[#9f1239] rounded-xl px-3 py-2 font-bold">
            <Ban className="w-4 h-4 shrink-0" />
            <span>ممنوع الحذف أو تعديل إعدادات الموقع</span>
          </div>
        </div>
      </div>

      {/* Command Input Card */}
      <div className="bg-white border border-[#e0ebf8] rounded-3xl p-5 sm:p-6 shadow-sm space-y-4">
        <div className="flex items-center justify-between flex-wrap gap-2">
          <label htmlFor="admin-ai-command" className="text-sm font-black text-[#102a43]">
            اكتب الأمر أو الصق قائمة المنتجات
          </label>
          <div className="flex items-center gap-2">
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
              disabled={isParsing || isExecuting}
              className="flex items-center gap-1.5 bg-[#059669] hover:bg-[#047857] text-white px-3.5 py-2 rounded-xl text-xs font-bold cursor-pointer shadow-xs transition-colors disabled:opacity-60"
            >
              <FileSpreadsheet className="w-4 h-4" />
              <span>رفع ملف Excel</span>
            </button>
          </div>
        </div>

        <textarea
          id="admin-ai-command"
          value={commandText}
          onChange={(e) => setCommandText(e.target.value)}
          onKeyDown={(e) => {
            if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && !isParsing) {
              handleAnalyzeCommand();
            }
          }}
          rows={4}
          placeholder="مثال: أضف صنفاً جديداً باسم بانادول إكسترا، سعر البيع 45 جنيهاً، الكمية 20 علبة، ورابط الصورة: https://..."
          className="w-full rounded-2xl border-2 border-[#cbd5e1] focus:border-[#0755b8] bg-[#f8fafc] focus:bg-white p-3.5 text-sm text-[#0f172a] outline-none transition-all leading-relaxed resize-y"
        />

        {excelFileName && (
          <div className="flex items-center justify-between bg-[#ecfdf5] border border-[#a7f3d0] rounded-xl px-3 py-2 text-xs text-[#065f46] font-bold">
            <span className="flex items-center gap-1.5">
              <FileSpreadsheet className="w-4 h-4" />
              <span>آخر ملف مرفوع: {excelFileName} ({excelRowCount} صف)</span>
            </span>
            <button
              type="button"
              onClick={() => {
                setExcelFileName('');
                setExcelRowCount(0);
              }}
              className="text-[#047857] hover:underline cursor-pointer"
            >
              مسح
            </button>
          </div>
        )}

        {/* Quick Examples */}
        <div className="space-y-1.5">
          <p className="text-[11px] font-bold text-[#64748b]">أمثلة سريعة للتجربة:</p>
          <div className="flex flex-wrap gap-2">
            {QUICK_EXAMPLES.map((ex) => (
              <button
                key={ex.title}
                type="button"
                onClick={() => setCommandText(ex.text)}
                className="text-[11px] font-bold bg-[#f1f5f9] hover:bg-[#e0f2fe] text-[#1e3a8a] border border-[#cbd5e1] hover:border-[#7dd3fc] px-3 py-1.5 rounded-xl cursor-pointer transition-colors"
              >
                {ex.title}
              </button>
            ))}
          </div>
        </div>

        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-1">
          <span className="text-[11px] text-[#64748b]">
            اضغط <b className="text-[#334155]">Ctrl + Enter</b> أو الزر التالي لتحليل الأمر وعرض جدول المراجعة قبل أي حفظ.
          </span>
          <button
            type="button"
            onClick={() => handleAnalyzeCommand()}
            disabled={isParsing || isExecuting || !commandText.trim()}
            className="flex items-center justify-center gap-2 bg-[#0755b8] hover:bg-[#06479b] text-white font-black text-sm px-6 py-2.5 rounded-xl shadow-md cursor-pointer transition-all disabled:opacity-50"
          >
            {isParsing ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin" />
                <span>جاري التحليل ومطابقة المخزون...</span>
              </>
            ) : (
              <>
                <Send className="w-4 h-4" />
                <span>تحليل الأمر وعرض المراجعة</span>
              </>
            )}
          </button>
        </div>

        {errorMsg && (
          <div className="bg-[#ffe4e6] border border-[#fda4af] text-[#9f1239] rounded-2xl p-3 text-xs sm:text-sm font-bold flex items-start gap-2">
            <XCircle className="w-4 h-4 shrink-0 mt-0.5" />
            <span>{errorMsg}</span>
          </div>
        )}
      </div>

      {/* Blocked Actions Safety Notice */}
      {blockedActions.length > 0 && (
        <div className="bg-[#fff7ed] border-2 border-[#fdba74] rounded-3xl p-4 sm:p-5 space-y-2 shadow-sm">
          <div className="flex items-center gap-2 text-[#9a3412] font-black text-sm">
            <Ban className="w-5 h-5" />
            <span>تم رفض طلبات غير مسموح بها لحماية المتجر</span>
          </div>
          <ul className="list-disc pr-5 text-xs sm:text-sm text-[#7c2d12] space-y-1">
            {blockedActions.map((msg, i) => (
              <li key={i}>{msg}</li>
            ))}
          </ul>
        </div>
      )}

      {/* Mandatory Preview & Review Table */}
      {previewOps.length > 0 && (
        <div className="bg-white border-2 border-[#0755b8] rounded-3xl overflow-hidden shadow-md">
          <div className="bg-[#eff6ff] border-b border-[#bfdbfe] p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <h3 className="text-base font-black text-[#102a43] flex items-center gap-2">
                <CheckSquare className="w-5 h-5 text-[#0755b8]" />
                <span>جدول المراجعة قبل الحفظ</span>
              </h3>
              {parseSummary && (
                <p className="text-xs text-[#1e40af] font-medium mt-1">{parseSummary}</p>
              )}
              <div className="flex items-center gap-2 flex-wrap mt-2 text-[11px] font-bold">
                <span className="bg-emerald-100 text-emerald-800 px-2.5 py-0.5 rounded-full">
                  جاهز للتنفيذ: {selectedOps.length}
                </span>
                {duplicateCount > 0 && (
                  <span className="bg-amber-100 text-amber-900 px-2.5 py-0.5 rounded-full">
                    مكرر (تم التنبيه): {duplicateCount}
                  </span>
                )}
                {notFoundCount > 0 && (
                  <span className="bg-rose-100 text-rose-800 px-2.5 py-0.5 rounded-full">
                    يحتاج تحديد صنف: {notFoundCount}
                  </span>
                )}
              </div>
            </div>

            <div className="flex items-center gap-2 flex-wrap">
              <button
                type="button"
                onClick={toggleSelectAllReady}
                className="text-xs font-bold bg-white border border-[#93c5fd] text-[#1e40af] hover:bg-[#dbeafe] px-3 py-2 rounded-xl cursor-pointer"
              >
                تحديد / إلغاء الجاهز
              </button>
              <button
                type="button"
                onClick={() => {
                  setPreviewOps([]);
                  setParseSummary('');
                }}
                disabled={isExecuting}
                className="text-xs font-bold bg-white border border-[#cbd5e1] text-[#475569] hover:bg-[#f1f5f9] px-3 py-2 rounded-xl cursor-pointer"
              >
                إلغاء المعاينة
              </button>
              <button
                type="button"
                onClick={handleConfirmExecute}
                disabled={isExecuting || selectedOps.length === 0}
                className="flex items-center gap-2 bg-[#f20c69] hover:bg-[#d8085b] text-white font-black text-xs sm:text-sm px-5 py-2.5 rounded-xl shadow-md cursor-pointer transition-all disabled:opacity-50"
              >
                {isExecuting ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />
                    <span>جاري الحفظ في Supabase...</span>
                  </>
                ) : (
                  <>
                    <CheckCircle2 className="w-4 h-4" />
                    <span>اعتماد وحفظ ({selectedOps.length})</span>
                  </>
                )}
              </button>
            </div>
          </div>

          {/* Desktop Table */}
          <div className="hidden lg:block overflow-x-auto">
            <table className="w-full text-right text-xs border-collapse">
              <thead>
                <tr className="bg-[#f8fafc] border-b border-[#e2e8f0] text-[#334155]">
                  <th className="p-3 w-10 text-center">موافقة</th>
                  <th className="p-3 w-28">نوع العملية</th>
                  <th className="p-3 min-w-[200px]">اسم المنتج</th>
                  <th className="p-3 w-36">السعر (ج.م)</th>
                  <th className="p-3 w-36">الكمية</th>
                  <th className="p-3 min-w-[220px]">رابط الصورة والمعاينة</th>
                  <th className="p-3 w-48">الحالة / التنبيه</th>
                  <th className="p-3 w-12 text-center">حذف</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#e2e8f0]">
                {previewOps.map((op) => {
                  const badge = ACTION_LABELS[op.action] || ACTION_LABELS.update;
                  const imgPreview = safeImageSrc(op.image_url);
                  const canToggle = op.status === 'ready';

                  return (
                    <tr
                      key={op.id}
                      className={
                        op.status === 'duplicate'
                          ? 'bg-[#fffbeb]'
                          : op.status === 'not_found'
                          ? 'bg-[#fff1f2]'
                          : op.selected
                          ? 'bg-white'
                          : 'bg-[#f8fafc] opacity-75'
                      }
                    >
                      <td className="p-3 text-center">
                        <button
                          type="button"
                          disabled={!canToggle}
                          onClick={() => updatePreviewOp(op.id, { selected: !op.selected })}
                          className="cursor-pointer disabled:cursor-not-allowed text-[#0755b8] disabled:text-[#94a3b8]"
                          aria-label="تحديد العملية"
                        >
                          {op.selected ? <CheckSquare className="w-5 h-5" /> : <Square className="w-5 h-5" />}
                        </button>
                      </td>

                      <td className="p-3">
                        <span
                          className={`inline-block px-2.5 py-1 rounded-lg border font-bold text-[11px] whitespace-nowrap ${badge.bg} ${badge.text} ${badge.border}`}
                        >
                          {badge.label}
                        </span>
                      </td>

                      <td className="p-3">
                        <input
                          type="text"
                          value={op.name_ar}
                          onChange={(e) => updatePreviewOp(op.id, { name_ar: e.target.value })}
                          className="w-full border border-[#cbd5e1] rounded-lg px-2.5 py-1.5 text-xs font-bold bg-white focus:border-[#0755b8] outline-none"
                        />
                        {op.matchedProduct && op.action !== 'add' && (
                          <div className="text-[10px] text-[#64748b] mt-1">
                            مطابق لـ: {op.matchedProduct.name_ar}
                          </div>
                        )}
                      </td>

                      <td className="p-3">
                        {op.matchedProduct && op.action !== 'add' && (
                          <div className="text-[10px] text-[#64748b] mb-1">
                            الحالي: <b>{op.matchedProduct.price}</b> ج.م
                          </div>
                        )}
                        <input
                          type="number"
                          min="0"
                          step="0.5"
                          value={op.price === null || op.price === undefined ? '' : op.price}
                          onChange={(e) =>
                            updatePreviewOp(op.id, {
                              price: e.target.value === '' ? null : Number(e.target.value)
                            })
                          }
                          placeholder={op.action === 'add' ? '0' : 'بدون تغيير'}
                          className="w-full border border-[#cbd5e1] rounded-lg px-2 py-1.5 text-xs font-bold bg-white focus:border-[#0755b8] outline-none"
                          dir="ltr"
                        />
                      </td>

                      <td className="p-3">
                        {op.matchedProduct && op.action !== 'add' && (
                          <div className="text-[10px] text-[#64748b] mb-1">
                            الحالي: <b>{op.matchedProduct.qty1}</b> {op.matchedProduct.unit1}
                          </div>
                        )}
                        <div className="flex items-center gap-1">
                          <input
                            type="number"
                            min="0"
                            step="1"
                            value={op.qty1 === null || op.qty1 === undefined ? '' : op.qty1}
                            onChange={(e) =>
                              updatePreviewOp(op.id, {
                                qty1: e.target.value === '' ? null : Math.round(Number(e.target.value))
                              })
                            }
                            placeholder={op.action === 'add' ? '0' : 'بدون تغيير'}
                            className="w-full border border-[#cbd5e1] rounded-lg px-2 py-1.5 text-xs font-bold bg-white focus:border-[#0755b8] outline-none"
                            dir="ltr"
                          />
                          <span className="text-[10px] text-[#475569] shrink-0">{op.unit1 || 'علبة'}</span>
                        </div>
                      </td>

                      <td className="p-3">
                        <div className="flex items-center gap-2">
                          <div className="w-10 h-10 rounded-lg border border-[#cbd5e1] bg-[#f8fafc] flex items-center justify-center overflow-hidden shrink-0">
                            {imgPreview && !brokenImages[op.id] ? (
                              <img
                                src={imgPreview}
                                alt={op.name_ar}
                                className="w-full h-full object-contain"
                                onError={() => setBrokenImages((prev) => ({ ...prev, [op.id]: true }))}
                              />
                            ) : (
                              <ImageIcon className="w-4 h-4 text-[#94a3b8]" />
                            )}
                          </div>
                          <input
                            type="url"
                            value={op.image_url || ''}
                            onChange={(e) => {
                              setBrokenImages((prev) => ({ ...prev, [op.id]: false }));
                              updatePreviewOp(op.id, { image_url: e.target.value || null });
                            }}
                            placeholder="https://..."
                            className="w-full border border-[#cbd5e1] rounded-lg px-2 py-1.5 text-[11px] bg-white focus:border-[#0755b8] outline-none"
                            dir="ltr"
                          />
                        </div>
                      </td>

                      <td className="p-3 space-y-1.5">
                        {op.status === 'ready' && (
                          <span className="inline-flex items-center gap-1 text-[11px] font-bold text-[#15803d]">
                            <CheckCircle2 className="w-3.5 h-3.5" />
                            <span>جاهز للحفظ</span>
                          </span>
                        )}
                        {op.warning && (
                          <p
                            className={`text-[11px] leading-snug font-bold ${
                              op.status === 'duplicate' ? 'text-[#92400e]' : 'text-[#9f1239]'
                            }`}
                          >
                            {op.warning}
                          </p>
                        )}
                        {op.status === 'duplicate' && op.matchedProduct && (
                          <button
                            type="button"
                            onClick={() => convertDuplicateToUpdate(op)}
                            className="inline-flex items-center gap-1 text-[10px] font-bold bg-[#0755b8] hover:bg-[#06479b] text-white px-2 py-1 rounded-lg cursor-pointer"
                          >
                            <ArrowLeftRight className="w-3 h-3" />
                            <span>تحويل إلى تعديل</span>
                          </button>
                        )}
                        {op.status === 'not_found' && op.suggestions && op.suggestions.length > 0 && (
                          <select
                            defaultValue=""
                            onChange={(e) => assignSuggestionToOp(op.id, e.target.value)}
                            className="w-full border border-[#fda4af] bg-white rounded-lg px-2 py-1 text-[11px] font-bold text-[#0f172a]"
                          >
                            <option value="">اختر الصنف المطابق...</option>
                            {op.suggestions.map((s) => (
                              <option key={s.item_key} value={s.item_key}>
                                {s.name_ar} ({s.price} ج.م)
                              </option>
                            ))}
                          </select>
                        )}
                      </td>

                      <td className="p-3 text-center">
                        <button
                          type="button"
                          onClick={() => removePreviewOp(op.id)}
                          className="p-1.5 rounded-lg text-[#64748b] hover:bg-[#ffe4e6] hover:text-[#be123c] cursor-pointer"
                          title="إزالة من المعاينة"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {/* Mobile Card Layout */}
          <div className="lg:hidden divide-y divide-[#e2e8f0]">
            {previewOps.map((op) => {
              const badge = ACTION_LABELS[op.action] || ACTION_LABELS.update;
              const imgPreview = safeImageSrc(op.image_url);
              return (
                <div
                  key={op.id}
                  className={`p-4 space-y-3 ${
                    op.status === 'duplicate'
                      ? 'bg-[#fffbeb]'
                      : op.status === 'not_found'
                      ? 'bg-[#fff1f2]'
                      : 'bg-white'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        disabled={op.status !== 'ready'}
                        onClick={() => updatePreviewOp(op.id, { selected: !op.selected })}
                        className="text-[#0755b8] disabled:text-[#94a3b8] cursor-pointer"
                      >
                        {op.selected ? <CheckSquare className="w-5 h-5" /> : <Square className="w-5 h-5" />}
                      </button>
                      <span
                        className={`px-2.5 py-0.5 rounded-lg border font-bold text-[11px] ${badge.bg} ${badge.text} ${badge.border}`}
                      >
                        {badge.label}
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() => removePreviewOp(op.id)}
                      className="text-[#64748b] hover:text-[#be123c] p-1 cursor-pointer"
                      title="إزالة من المعاينة"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>

                  <div>
                    <label className="text-[11px] font-bold text-[#475569] block mb-1">اسم المنتج</label>
                    <input
                      type="text"
                      value={op.name_ar}
                      onChange={(e) => updatePreviewOp(op.id, { name_ar: e.target.value })}
                      className="w-full border border-[#cbd5e1] rounded-xl px-3 py-2 text-xs font-bold bg-white outline-none"
                    />
                  </div>

                  <div className="grid grid-cols-2 gap-2.5">
                    <div>
                      <label className="text-[11px] font-bold text-[#475569] block mb-1">
                        السعر (ج.م) {op.matchedProduct && op.action !== 'add' ? `(كان ${op.matchedProduct.price})` : ''}
                      </label>
                      <input
                        type="number"
                        min="0"
                        step="0.5"
                        value={op.price === null || op.price === undefined ? '' : op.price}
                        onChange={(e) =>
                          updatePreviewOp(op.id, {
                            price: e.target.value === '' ? null : Number(e.target.value)
                          })
                        }
                        placeholder="بدون تغيير"
                        className="w-full border border-[#cbd5e1] rounded-xl px-3 py-2 text-xs font-bold bg-white outline-none"
                        dir="ltr"
                      />
                    </div>
                    <div>
                      <label className="text-[11px] font-bold text-[#475569] block mb-1">
                        الكمية ({op.unit1 || 'علبة'}) {op.matchedProduct && op.action !== 'add' ? `(كان ${op.matchedProduct.qty1})` : ''}
                      </label>
                      <input
                        type="number"
                        min="0"
                        step="1"
                        value={op.qty1 === null || op.qty1 === undefined ? '' : op.qty1}
                        onChange={(e) =>
                          updatePreviewOp(op.id, {
                            qty1: e.target.value === '' ? null : Math.round(Number(e.target.value))
                          })
                        }
                        placeholder="بدون تغيير"
                        className="w-full border border-[#cbd5e1] rounded-xl px-3 py-2 text-xs font-bold bg-white outline-none"
                        dir="ltr"
                      />
                    </div>
                  </div>

                  <div>
                    <label className="text-[11px] font-bold text-[#475569] block mb-1">رابط الصورة</label>
                    <div className="flex items-center gap-2">
                      <div className="w-10 h-10 rounded-lg border border-[#cbd5e1] bg-[#f8fafc] flex items-center justify-center overflow-hidden shrink-0">
                        {imgPreview && !brokenImages[op.id] ? (
                          <img
                            src={imgPreview}
                            alt={op.name_ar}
                            className="w-full h-full object-contain"
                            onError={() => setBrokenImages((prev) => ({ ...prev, [op.id]: true }))}
                          />
                        ) : (
                          <ImageIcon className="w-4 h-4 text-[#94a3b8]" />
                        )}
                      </div>
                      <input
                        type="url"
                        value={op.image_url || ''}
                        onChange={(e) => {
                          setBrokenImages((prev) => ({ ...prev, [op.id]: false }));
                          updatePreviewOp(op.id, { image_url: e.target.value || null });
                        }}
                        placeholder="https://..."
                        className="w-full border border-[#cbd5e1] rounded-xl px-3 py-2 text-xs bg-white outline-none"
                        dir="ltr"
                      />
                    </div>
                  </div>

                  {op.warning && (
                    <p
                      className={`text-xs font-bold ${
                        op.status === 'duplicate' ? 'text-[#92400e]' : 'text-[#9f1239]'
                      }`}
                    >
                      {op.warning}
                    </p>
                  )}

                  {op.status === 'duplicate' && op.matchedProduct && (
                    <button
                      type="button"
                      onClick={() => convertDuplicateToUpdate(op)}
                      className="inline-flex items-center gap-1.5 text-xs font-bold bg-[#0755b8] text-white px-3 py-1.5 rounded-xl cursor-pointer"
                    >
                      <ArrowLeftRight className="w-3.5 h-3.5" />
                      <span>تحويل إلى تعديل على الصنف الموجود</span>
                    </button>
                  )}

                  {op.status === 'not_found' && op.suggestions && op.suggestions.length > 0 && (
                    <select
                      defaultValue=""
                      onChange={(e) => assignSuggestionToOp(op.id, e.target.value)}
                      className="w-full border border-[#fda4af] bg-white rounded-xl px-3 py-2 text-xs font-bold"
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

      {/* Execution Results */}
      {executionResults.length > 0 && (
        <div className="bg-white border border-[#e0ebf8] rounded-3xl p-5 shadow-sm space-y-2.5">
          <h3 className="text-sm font-black text-[#102a43]">نتيجة تنفيذ العمليات الأخيرة</h3>
          <div className="space-y-2">
            {executionResults.map((res, idx) => (
              <div
                key={res.id || idx}
                className={`flex items-start gap-2 rounded-xl px-3.5 py-2.5 text-xs font-bold border ${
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
        </div>
      )}

      {/* Operation Logs History */}
      <div className="bg-white border border-[#e0ebf8] rounded-3xl overflow-hidden shadow-sm">
        <div className="p-4 sm:p-5 border-b border-[#e2e8f0] flex items-center justify-between flex-wrap gap-2">
          <h3 className="text-sm sm:text-base font-black text-[#102a43] flex items-center gap-2">
            <History className="w-4 h-4 text-[#0755b8]" />
            <span>سجل عمليات المساعد الذكي ({logs.length})</span>
          </h3>
          <button
            type="button"
            onClick={loadLogs}
            disabled={loadingLogs}
            className="flex items-center gap-1.5 text-xs font-bold text-[#0755b8] hover:bg-[#eff6ff] border border-[#bfdbfe] px-3 py-1.5 rounded-xl cursor-pointer disabled:opacity-60"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loadingLogs ? 'animate-spin' : ''}`} />
            <span>تحديث السجل</span>
          </button>
        </div>

        {logs.length === 0 ? (
          <div className="p-8 text-center text-xs text-[#64748b]">
            لا توجد عمليات مسجلة حتى الآن. كل عملية ينفذها المساعد أو يمنعها ستظهر هنا تلقائياً.
          </div>
        ) : (
          <div className="divide-y divide-[#e2e8f0] max-h-[380px] overflow-y-auto">
            {logs.map((log) => {
              const badge = ACTION_LABELS[log.action] || {
                label: log.action,
                bg: 'bg-[#f1f5f9]',
                text: 'text-[#334155]',
                border: 'border-[#cbd5e1]'
              };
              return (
                <div key={log.id} className="p-3.5 sm:p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs">
                  <div className="space-y-1">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span
                        className={`px-2 py-0.5 rounded-lg border font-bold text-[10px] ${badge.bg} ${badge.text} ${badge.border}`}
                      >
                        {badge.label}
                      </span>
                      <span
                        className={`px-2 py-0.5 rounded-full font-bold text-[10px] ${
                          log.status === 'success'
                            ? 'bg-emerald-100 text-emerald-800'
                            : log.status === 'duplicate'
                            ? 'bg-amber-100 text-amber-800'
                            : 'bg-rose-100 text-rose-800'
                        }`}
                      >
                        {log.status === 'success'
                          ? 'تم التنفيذ'
                          : log.status === 'duplicate'
                          ? 'تم منع التكرار'
                          : log.status === 'blocked'
                          ? 'محظور'
                          : 'خطأ'}
                      </span>
                      <span className="font-black text-[#0f172a]">{log.productName}</span>
                    </div>
                    <p className="text-[#334155] font-medium">{log.summary}</p>
                  </div>
                  <span className="text-[11px] text-[#64748b] whitespace-nowrap shrink-0">
                    {formatLogTime(log.timestamp)}
                  </span>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
};
