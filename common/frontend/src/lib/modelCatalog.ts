export interface DynamicModelItem {
  id: string;
  name: string;
  desc?: string;
  badge?: string;
  isCustom?: boolean;
  sizeGb?: string;
  isInstalled?: boolean;
}

const DECOMMISSIONED_GROQ_MODELS = new Set([
  'llama-3.3-70b-versatile',
  'llama-3.2-90b-vision-preview',
  'llama-3.2-11b-vision-preview',
  'meta-llama/llama-4-scout-17b-16e-instruct',
  'qwen/qwen3.6-27b',
]);

export const DEFAULT_GROQ_CATALOG: DynamicModelItem[] = [
  { id: 'qwen/qwen3.8-27b', name: 'Qwen 3.8 27B', badge: 'Recommended Actuator', desc: 'Fast vision & OS computer-use actuator' },
  { id: 'openai/gpt-oss-120b', name: 'GPT-OSS 120B', badge: 'Deep Reasoning', desc: 'Ultra-high reasoning capacity & coding' },
  { id: 'openai/gpt-oss-20b', name: 'GPT-OSS 20B', badge: 'Ultra-Fast', desc: 'Sub-300ms speed for rapid actions' },
  { id: 'llama-3.1-8b-instant', name: 'Llama 3.1 8B Instant', badge: 'Fast', desc: 'Low-latency small model' },
  { id: 'deepseek-r1-distill-llama-70b', name: 'DeepSeek R1 Distill 70B', badge: 'Thinking', desc: 'DeepSeek reasoning distilled on Groq' },
];

export const DEFAULT_GEMINI_CATALOG: DynamicModelItem[] = [
  { id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash', badge: 'Recommended RAG', desc: 'Fast multimodal reasoning & high-volume RAG' },
  { id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro', badge: 'Deep Context', desc: 'Complex reasoning across 2M token context window' },
  { id: 'gemini-2.0-flash', name: 'Gemini 2.0 Flash', badge: 'Fast Synthesis', desc: 'Ultra-responsive document chunk synthesis' },
  { id: 'gemini-2.0-flash-lite', name: 'Gemini 2.0 Flash Lite', badge: 'Lite', desc: 'Lightweight & quota-friendly' },
  { id: 'gemini-1.5-flash', name: 'Gemini 1.5 Flash', badge: 'Stable', desc: 'Proven long-context workhorse' },
  { id: 'gemini-1.5-pro', name: 'Gemini 1.5 Pro', badge: 'Pro Reasoning', desc: 'High capability multi-turn analysis' },
  { id: 'gemini-flash-latest', name: 'Gemini Flash Latest', badge: 'Auto-Update', desc: 'Always points to the latest active Flash release' },
];

export const DEFAULT_OLLAMA_CATALOG: DynamicModelItem[] = [
  { id: 'gemma3:4b', name: 'gemma3:4b', badge: 'Fast Local', desc: '4.3B • 3.1 GB • Fast Triage & Vision', sizeGb: '3.1 GB', isInstalled: false },
  { id: 'qwen3.5:9b', name: 'qwen3.5:9b', badge: 'High Knowledge', desc: '9.7B • 6.1 GB • Deep Reasoning & Code', sizeGb: '6.1 GB', isInstalled: false },
  { id: 'qwen2.5:7b', name: 'qwen2.5:7b', badge: 'Recommended', desc: '7.6B • 4.7 GB • Fast Instruction & Code', sizeGb: '4.7 GB', isInstalled: false },
  { id: 'llama3.2:latest', name: 'llama3.2:latest', badge: 'Fast Local', desc: '3.2B • 2.0 GB • Lightweight Local Model', sizeGb: '2.0 GB', isInstalled: false },
  { id: 'deepseek-r1:8b', name: 'deepseek-r1:8b', badge: 'Local Reasoning', desc: '8.0B • 4.9 GB • Local Chain-of-Thought', sizeGb: '4.9 GB', isInstalled: false },
  { id: 'mistral:latest', name: 'mistral:latest', badge: 'Stable', desc: '7.2B • 4.1 GB • Fast General-Purpose', sizeGb: '4.1 GB', isInstalled: false },
  { id: 'llava:latest', name: 'llava:latest', badge: 'Vision', desc: '7.0B • 4.5 GB • Multimodal Vision Model', sizeGb: '4.5 GB', isInstalled: false },
];

export const DEFAULT_DEEPSEEK_CATALOG: DynamicModelItem[] = [
  { id: 'deepseek-chat', name: 'DeepSeek-V3 (Chat)', badge: 'Recommended', desc: 'General conversation & code execution' },
  { id: 'deepseek-reasoner', name: 'DeepSeek-R1 (Reasoner)', badge: 'Thinking', desc: 'Deep chain-of-thought reasoning' },
];

export const DEFAULT_MIMO_CATALOG: DynamicModelItem[] = [
  { id: 'mimo-v1', name: 'Mimo v1', badge: 'Active', desc: 'Fast agent action model' },
];

export const DEFAULT_OPENROUTER_CATALOG: DynamicModelItem[] = [
  { id: 'google/gemini-2.0-flash-exp:free', name: 'Gemini 2.0 Flash (Free)', badge: 'Free • Vision', desc: 'Free multimodal vision & reasoning on OpenRouter' },
  { id: 'qwen/qwen2.5-vl-72b-instruct:free', name: 'Qwen 2.5 VL 72B (Free)', badge: 'Free • Vision', desc: 'Free vision-language model for UI actions' },
  { id: 'meta-llama/llama-3.3-70b-instruct:free', name: 'Llama 3.3 70B (Free)', badge: 'Free • Chat', desc: 'Fast free open-weight instruction model' },
  { id: 'deepseek/deepseek-chat-v3-0324:free', name: 'DeepSeek V3 (Free)', badge: 'Free • Reasoning', desc: 'Free DeepSeek V3 endpoint via OpenRouter' },
  { id: 'openai/gpt-4o-mini', name: 'GPT-4o Mini', badge: 'Paid • Fast', desc: 'Compact multimodal model via OpenRouter' },
];

export const DEFAULT_NANOGPT_CATALOG: DynamicModelItem[] = [
  { id: 'gpt-4o-mini', name: 'GPT-4o Mini', badge: 'Fast Vision', desc: 'Fast multimodal model on NanoGPT' },
  { id: 'deepseek-chat', name: 'DeepSeek V3', badge: 'Reasoning', desc: 'DeepSeek chat model via NanoGPT' },
  { id: 'claude-3-5-sonnet-20241022', name: 'Claude 3.5 Sonnet', badge: 'Pro', desc: 'High-accuracy agent model via NanoGPT' },
];

export async function fetchDynamicModels(
  provider: string,
  apiKey?: string,
  customUrl?: string
): Promise<{ models: DynamicModelItem[]; error?: string; isLive: boolean }> {
  const prov = (provider || 'groq').toLowerCase().trim();

  // 1. Google Gemini
  if (prov === 'gemini') {
    if (!apiKey?.trim()) {
      return { models: DEFAULT_GEMINI_CATALOG, isLive: false };
    }
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey.trim())}`;
      const res = await fetch(url);
      if (!res.ok) {
        return {
          models: DEFAULT_GEMINI_CATALOG,
          error: `Google API error ${res.status}`,
          isLive: false,
        };
      }
      const data = await res.json();
      const rawList = Array.isArray(data.models) ? data.models : [];
      const filtered = rawList
        .filter((m: any) => {
          const methods = m.supportedGenerationMethods || [];
          return methods.includes('generateContent');
        })
        .map((m: any) => {
          const cleanId = (m.name || '').replace(/^models\//, '');
          const isFlash = cleanId.toLowerCase().includes('flash');
          const isPro = cleanId.toLowerCase().includes('pro');
          return {
            id: cleanId,
            name: m.displayName || cleanId,
            desc: m.description ? m.description.slice(0, 85) + (m.description.length > 85 ? '...' : '') : 'Google Gemini model',
            badge: isFlash ? 'Flash' : isPro ? 'Pro' : 'Gemini',
          };
        });

      if (filtered.length === 0) {
        return { models: DEFAULT_GEMINI_CATALOG, isLive: false };
      }
      return { models: filtered, isLive: true };
    } catch (err: any) {
      return {
        models: DEFAULT_GEMINI_CATALOG,
        error: err?.message || 'Network error fetching Gemini models',
        isLive: false,
      };
    }
  }

  // 2. Groq
  if (prov === 'groq') {
    if (!apiKey?.trim()) {
      return { models: DEFAULT_GROQ_CATALOG, isLive: false };
    }
    try {
      const res = await fetch('https://api.groq.com/openai/v1/models', {
        headers: { Authorization: `Bearer ${apiKey.trim()}` },
      });
      if (!res.ok) {
        return {
          models: DEFAULT_GROQ_CATALOG,
          error: `Groq API error ${res.status}`,
          isLive: false,
        };
      }
      const data = await res.json();
      const rawList = Array.isArray(data.data) ? data.data : [];
      const liveModels: DynamicModelItem[] = rawList
        .filter((m: any) => m.id && !DECOMMISSIONED_GROQ_MODELS.has(m.id))
        .map((m: any) => {
          const id = m.id as string;
          const isQwen = id.toLowerCase().includes('qwen');
          const isGpt = id.toLowerCase().includes('gpt-oss');
          const isLlama = id.toLowerCase().includes('llama');
          const isR1 = id.toLowerCase().includes('r1');
          return {
            id,
            name: id,
            desc: `Groq fast inference endpoint (owned by ${m.owned_by || 'groq'})`,
            badge: isQwen ? 'Actuator' : isGpt ? 'Reasoning' : isR1 ? 'Thinking' : isLlama ? 'Llama' : 'Groq',
          };
        });

      // Sort so recommended actuator models appear first
      liveModels.sort((a, b) => {
        const aScore = a.id.includes('qwen3.8') ? 10 : a.id.includes('gpt-oss') ? 8 : a.id.includes('llama-3.1') ? 6 : 1;
        const bScore = b.id.includes('qwen3.8') ? 10 : b.id.includes('gpt-oss') ? 8 : b.id.includes('llama-3.1') ? 6 : 1;
        return bScore - aScore;
      });

      return { models: liveModels.length > 0 ? liveModels : DEFAULT_GROQ_CATALOG, isLive: true };
    } catch (err: any) {
      return {
        models: DEFAULT_GROQ_CATALOG,
        error: err?.message || 'Network error fetching Groq models',
        isLive: false,
      };
    }
  }

  // 3. Ollama (local endpoint)
  if (prov === 'ollama') {
    try {
      const res = await fetch('http://localhost:11434/api/tags');
      const installedModels: DynamicModelItem[] = [];
      const installedIds = new Set<string>();

      if (res.ok) {
        const data = await res.json();
        const rawList = Array.isArray(data.models) ? data.models : [];
        for (const m of rawList) {
          const id = m.name || m.model;
          if (!id) continue;
          installedIds.add(id);
          const sizeMb = Math.round((m.size || 0) / (1024 * 1024));
          const sizeGbStr = m.size ? (m.size / (1024 * 1024 * 1024)).toFixed(1) + ' GB' : `${sizeMb} MB`;
          const paramStr = m.details?.parameter_size ? `${m.details.parameter_size} • ` : '';
          installedModels.push({
            id,
            name: id,
            desc: `Installed • ${paramStr}${sizeGbStr}`,
            badge: 'Installed ✓',
            sizeGb: sizeGbStr,
            isInstalled: true,
          });
        }
      }

      // Merge popular downloadable models that are not installed yet
      const availableDownloads = DEFAULT_OLLAMA_CATALOG.filter((m) => !installedIds.has(m.id)).map((m) => ({
        ...m,
        isInstalled: false,
        badge: 'Available',
      }));

      const combined = [...installedModels, ...availableDownloads];
      if (combined.length > 0) return { models: combined, isLive: installedModels.length > 0 };
    } catch {
      // Fallback
    }
    return { models: DEFAULT_OLLAMA_CATALOG, isLive: false };
  }

  // 4. DeepSeek
  if (prov === 'deepseek') {
    if (!apiKey?.trim()) {
      return { models: DEFAULT_DEEPSEEK_CATALOG, isLive: false };
    }
    try {
      const res = await fetch('https://api.deepseek.com/models', {
        headers: { Authorization: `Bearer ${apiKey.trim()}` },
      });
      if (res.ok) {
        const data = await res.json();
        const rawList = Array.isArray(data.data) ? data.data : [];
        const models: DynamicModelItem[] = rawList.map((m: any) => ({
          id: m.id,
          name: m.id,
          desc: 'DeepSeek model',
          badge: m.id.includes('reasoner') ? 'Thinking' : 'Chat',
        }));
        if (models.length > 0) return { models, isLive: true };
      }
    } catch {
      // Fallback
    }
    return { models: DEFAULT_DEEPSEEK_CATALOG, isLive: false };
  }

  // 5. Mimo
  if (prov === 'mimo') {
    return { models: DEFAULT_MIMO_CATALOG, isLive: false };
  }

  // 5b. OpenRouter
  if (prov === 'openrouter') {
    try {
      const headers: Record<string, string> = {};
      if (apiKey?.trim()) headers['Authorization'] = `Bearer ${apiKey.trim()}`;
      const res = await fetch('https://openrouter.ai/api/v1/models', { headers });
      if (res.ok) {
        const data = await res.json();
        const rawList = Array.isArray(data.data) ? data.data : [];
        const models: DynamicModelItem[] = rawList
          .filter((m: any) => m.id)
          .map((m: any) => {
            const id = String(m.id);
            const isFree = id.endsWith(':free') || (m.pricing?.prompt === '0' && m.pricing?.completion === '0');
            return {
              id,
              name: m.name || id,
              desc: m.description ? String(m.description).slice(0, 85) : 'OpenRouter model',
              badge: isFree ? 'Free' : 'OpenRouter',
            };
          });
        models.sort((a, b) => {
          const aScore = a.badge === 'Free' ? 10 : 1;
          const bScore = b.badge === 'Free' ? 10 : 1;
          return bScore - aScore;
        });
        if (models.length > 0) return { models, isLive: true };
      }
    } catch {
      // Fallback
    }
    return { models: DEFAULT_OPENROUTER_CATALOG, isLive: false };
  }

  // 5c. NanoGPT
  if (prov === 'nanogpt') {
    try {
      const headers: Record<string, string> = {};
      if (apiKey?.trim()) headers['Authorization'] = `Bearer ${apiKey.trim()}`;
      const res = await fetch('https://nano-gpt.com/api/v1/models', { headers });
      if (res.ok) {
        const data = await res.json();
        const rawList = Array.isArray(data.data) ? data.data : [];
        const models: DynamicModelItem[] = rawList
          .filter((m: any) => m.id)
          .map((m: any) => ({
            id: String(m.id),
            name: m.name || String(m.id),
            desc: 'NanoGPT model',
            badge: 'NanoGPT',
          }));
        if (models.length > 0) return { models, isLive: true };
      }
    } catch {
      // Fallback
    }
    return { models: DEFAULT_NANOGPT_CATALOG, isLive: false };
  }

  // 6. Custom OpenAI compatible
  if (prov === 'custom') {
    const base = (customUrl || '').replace(/\/+$/, '');
    if (base) {
      try {
        const url = base.endsWith('/models') ? base : `${base}/models`;
        const headers: Record<string, string> = {};
        if (apiKey?.trim()) headers['Authorization'] = `Bearer ${apiKey.trim()}`;
        const res = await fetch(url, { headers });
        if (res.ok) {
          const data = await res.json();
          const rawList = Array.isArray(data.data) ? data.data : [];
          const models: DynamicModelItem[] = rawList.map((m: any) => ({
            id: m.id,
            name: m.id,
            desc: 'Custom OpenAI-compatible model',
            badge: 'Custom',
          }));
          if (models.length > 0) return { models, isLive: true };
        }
      } catch {
        // Fallback
      }
    }
    return {
      models: [{ id: 'default', name: 'Custom Default', desc: 'Custom OpenAI endpoint default model', badge: 'Custom' }],
      isLive: false,
    };
  }

  return { models: DEFAULT_GROQ_CATALOG, isLive: false };
}
