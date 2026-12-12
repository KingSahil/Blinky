import { emit, listen } from '@tauri-apps/api/event';
import { convertFileSrc } from '@tauri-apps/api/core';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { ArrowUp, ArrowDown, Bot, Loader2, Minus, Sparkles, X, Settings, Check, Mic, Volume2, Globe, Square, QrCode, Paperclip, Film, Image as ImageIcon, Music, FileVideo, BookOpen, Cpu, Zap, Brain, Cloud, Wrench, Key, Smartphone, MessageSquare, Command, Palette, Info, Clock, Trash2, Plus, Search, ChevronDown, Edit3, RefreshCw, Sliders, LogIn, LogOut, ExternalLink, HelpCircle, Download } from 'lucide-react';
import { AnchorHTMLAttributes, FormEvent, useEffect, useRef, useState, cloneElement, isValidElement } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import QRCode from 'qrcode';
import { runAutopilotLoop, extractTextToType, shouldPressEnterAfterTyping, isScrollAction, getScrollDirection, isClickInstruction, isSingleActionQuery, createEmptyTutorResult, getPhysicalClickablePoint } from './lib/autopilot';
import {
  getCurrentGuideSteps,
  getDisplaySteps,
  getHighlightSteps,
  mergeGuideHistory,
  shouldCompleteStepOnHighlightClick,
  shouldShowSummaryBubble,
} from './lib/guidance';
import { runTutor, cancelTutor, showOverlay, hideOverlay, resizeCommandWindow, setCommandWindowSize, getSettings, saveSettings, resizeAndMoveCommandWindow, clickElement, clickScreenPoint, openUrl, openFolder, typeText, scrollAtPoint, pauseWakeWord, resumeWakeWord, logDebugMessage, confirmRecipeSave, setAgentCursorVisibility, getSecureTransportInfo, getMobilePairingPayload, regenerateRemoteToken, openNotebookWindow, startOAuthPkce, signOutOAuth, detectLocalOllama, pullOllamaModel, openApiKeyGuide } from './lib/tauri';

import { linkCitationMarkers, preprocessMarkdown } from './lib/citations';
import {
  fetchDynamicModels,
  type DynamicModelItem,
  DEFAULT_GROQ_CATALOG,
  DEFAULT_GEMINI_CATALOG,
  DEFAULT_OLLAMA_CATALOG,
} from './lib/modelCatalog';
import { getSarvamErrorMessage } from './lib/tts';
import { SarvamSpeechToTextStream, SarvamTextToSpeechStream } from './lib/sarvamStream';
import {
  AssemblyAIVoiceAgent,
  AssemblyAIRealtimeSTT,
  transcribeAudioWithAssemblyAI,
  floatTo16BitPCM,
  playPCM16Audio
} from './lib/assemblyaiVoice';
import { AdaptiveTransportManager } from './lib/adaptiveTransport';
import type { TutorConversationMessage, TutorProgress, TutorResult } from './lib/types';
import type { SecureTransportInfo, MobilePairingPayload, OllamaDetectionResult } from './lib/tauri';
import { pingModel, type PingResult } from './lib/modelPing';
import {
  listPcChatSessions,
  getActivePcSession,
  savePcChatSession,
  createPcChatSession,
  deletePcChatSession,
  clearAllPcChatSessions,
  switchPcChatSession,
  generatePcSessionTitle,
  type PcChatSession,
} from './lib/sessionStorage';


interface AttachedMedia {
  path: string;
  name: string;
  type: 'video' | 'image' | 'audio' | 'other';
  previewUrl?: string;
}

function getMediaType(filePath: string): 'video' | 'image' | 'audio' | 'other' {
  const ext = filePath.split('.').pop()?.toLowerCase() || '';
  if (['mp4', 'mov', 'mkv', 'avi', 'webm', 'flv', 'wmv', 'm4v'].includes(ext)) return 'video';
  if (['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'svg'].includes(ext)) return 'image';
  if (['mp3', 'wav', 'aac', 'm4a', 'flac', 'ogg', 'wma'].includes(ext)) return 'audio';
  return 'other';
}

function getFileName(filePath: string): string {
  const parts = filePath.split(/[\\/]/);
  return parts[parts.length - 1] || filePath;
}

interface TargetClickedPayload {
  step?: number;
  target_text?: string;
  instruction?: string;
}

interface TutorRunOptions {
  resetProgress?: boolean;
  preserveStepsDuringRun?: boolean;
}

function getLinkText(children: AnchorHTMLAttributes<HTMLAnchorElement>['children']): string {
  if (typeof children === 'string' || typeof children === 'number') {
    return String(children);
  }

  if (Array.isArray(children)) {
    return children.map(getLinkText).join('');
  }

  return '';
}

function ExternalMarkdownLink({ href, children }: AnchorHTMLAttributes<HTMLAnchorElement>) {
  const linkText = getLinkText(children);
  const isCitation = /^\d+$/.test(linkText);

  return (
    <a
      href={href}
      className={isCitation ? 'citation-link' : 'markdown-link'}
      title={isCitation ? `Open source [${linkText}]` : href}
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        if (href) {
          void openUrl(href);
        }
      }}
    >
      {isCitation ? `[${linkText}]` : children}
    </a>
  );
}


/** Renders the desktop command bar and coordinates its interactive workflows. */
export function CommandBar() {
  const [question, setQuestion] = useState('');
  const [attachedFiles, setAttachedFiles] = useState<AttachedMedia[]>([]);
  const [isDraggingOver, setIsDraggingOver] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const addAttachedFiles = (paths: string[]) => {
    setAttachedFiles((prev) => {
      const existing = new Set(prev.map((f) => f.path));
      const newItems: AttachedMedia[] = [];
      for (const p of paths) {
        if (!existing.has(p) && p.trim()) {
          const type = getMediaType(p);
          let previewUrl: string | undefined = undefined;
          try {
            if (type === 'image') {
              previewUrl = convertFileSrc(p);
            }
          } catch {
            // ignore
          }
          newItems.push({
            path: p,
            name: getFileName(p),
            type,
            previewUrl,
          });
          existing.add(p);
        }
      }
      return [...prev, ...newItems];
    });
  };

  const removeAttachedFile = (pathToRemove: string) => {
    setAttachedFiles((prev) => prev.filter((f) => f.path !== pathToRemove));
  };

  const handleFileInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files || files.length === 0) return;
    const paths: string[] = [];
    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      const nativePath = (file as any).path || (file as any).webkitRelativePath || file.name;
      if (nativePath) paths.push(nativePath);
    }
    addAttachedFiles(paths);
    e.target.value = '';
  };

  const [isRunning, setIsRunning] = useState(false);
  const isRunningRef = useRef(false);
  useEffect(() => {
    isRunningRef.current = isRunning;
  }, [isRunning]);
  const [webSearchEnabled, setWebSearchEnabled] = useState(false);
  const [agentModeEnabled, setAgentModeEnabled] = useState(false);
  const defaultStatus = 'Ask anything on your screen';


  const [isResizing, setIsResizing] = useState(false);
  const resizeRef = useRef<{
    startX: number;
    initialWidth: number;
    initialHeight: number;

    initialX: number;
    initialY: number;
    scaleFactor: number;
    side: 'left' | 'right';
  } | null>(null);

  const startResize = async (event: React.PointerEvent<HTMLDivElement>, side: 'left' | 'right') => {
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);

    const appWindow = getCurrentWindow();
    const size = await appWindow.innerSize();
    const position = await appWindow.outerPosition();
    const scaleFactor = await appWindow.scaleFactor();

    resizeRef.current = {
      startX: event.screenX,
      initialWidth: size.width / scaleFactor,
      initialHeight: size.height / scaleFactor,
      initialX: position.x / scaleFactor,
      initialY: position.y / scaleFactor,
      scaleFactor,
      side
    };
    setIsResizing(true);
  };

  const handleResize = async (event: React.PointerEvent<HTMLDivElement>) => {
    if (!isResizing || !resizeRef.current) return;

    const { startX, initialWidth, initialHeight, initialX, initialY, scaleFactor, side } = resizeRef.current;
    const dx = (event.screenX - startX) / scaleFactor;

    if (side === 'right') {
      const newWidth = Math.max(560, initialWidth + dx);
      await resizeAndMoveCommandWindow(initialX, initialY, newWidth, initialHeight);
    } else if (side === 'left') {
      const newWidth = Math.max(560, initialWidth - dx);
      const newX = initialX + (initialWidth - newWidth);
      await resizeAndMoveCommandWindow(newX, initialY, newWidth, initialHeight);
    }
  };

  const stopResize = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!isResizing) return;
    event.currentTarget.releasePointerCapture(event.pointerId);
    setIsResizing(false);
    resizeRef.current = null;
  };
  const [status, setStatus] = useState(defaultStatus);
  const statusRef = useRef(defaultStatus);
  useEffect(() => {
    statusRef.current = status;
  }, [status]);
  const [spokenStatus, setSpokenStatus] = useState<string>('');
  const [isTtsActive, setIsTtsActive] = useState<boolean>(false);
  const [steps, setSteps] = useState<any[]>([]);
  const [showGuideCompletionSummary, setShowGuideCompletionSummary] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const [pcSessions, setPcSessions] = useState<PcChatSession[]>([]);
  const [activePcSession, setActivePcSession] = useState<PcChatSession | null>(null);
  const historyDropdownRef = useRef<HTMLDivElement | null>(null);
  const historyToggleRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    const initial = getActivePcSession();
    setActivePcSession(initial);
    setPcSessions(listPcChatSessions());
    if (initial.messages.length > 0) {
      conversationHistoryRef.current = initial.messages.slice(-8).map((m) => ({
        role: m.role === 'user' ? 'student' : 'blinky',
        content: m.text,
      }));
    }
  }, []);
  const [provider, setProvider] = useState('groq');
  const [shortcut, setShortcut] = useState('Enter');
  const defaultAaiKey = (import.meta as any).env?.VITE_ASSEMBLY_AI_API_KEY || '';
  const [sarvamApiKey, setSarvamApiKey] = useState('');
  const [assemblyaiApiKey, setAssemblyaiApiKey] = useState(defaultAaiKey);
  const assemblyaiApiKeyRef = useRef(defaultAaiKey);
  const [voiceProvider, setVoiceProvider] = useState<'assemblyai' | 'sarvam'>('assemblyai');
  const voiceProviderRef = useRef<'assemblyai' | 'sarvam'>('assemblyai');
  // Always realtime agent (thinks while you speak) — no mode toggle.
  const [assemblyaiVoiceMode] = useState<'agent' | 'realtime_stt'>('agent');
  const assemblyaiAgentRef = useRef<AssemblyAIVoiceAgent | null>(null);
  const assemblyaiSttRef = useRef<AssemblyAIRealtimeSTT | null>(null);
  const assemblyaiAudioSourceRef = useRef<AudioBufferSourceNode | null>(null);
  const [groqApiKey, setGroqApiKey] = useState('');
  const [deepseekApiKey, setDeepseekApiKey] = useState('');
  const [openrouterApiKey, setOpenrouterApiKey] = useState(
    () => localStorage.getItem('blinky_openrouter_api_key') || ''
  );
  const [nanogptApiKey, setNanogptApiKey] = useState(
    () => localStorage.getItem('blinky_nanogpt_api_key') || ''
  );
  const [ollamaModel, setOllamaModel] = useState('qwen2.5:1.5b');
  const [ollamaSecondaryModel, setOllamaSecondaryModel] = useState(
    () => localStorage.getItem('blinky_ollama_secondary_model') || 'qwen2.5:7b'
  );
  const [ollamaPullingModel, setOllamaPullingModel] = useState<string | null>(null);
  const [providerOrder, setProviderOrder] = useState<string[]>([]);
  const providerOrderRef = useRef<string[]>([]);
  const [selectedKeyProvider, setSelectedKeyProvider] = useState<'openrouter' | 'nanogpt' | 'ollama' | 'gemini' | 'groq' | 'deepseek' | 'assemblyai' | 'sarvam' | 'custom'>('gemini');
  const [showKeyPicker, setShowKeyPicker] = useState<boolean>(true);
  const [customUrl, setCustomUrl] = useState('');
  const [customModel, setCustomModel] = useState('');
  const [customApiKey, setCustomApiKey] = useState('');
  const [oauthLoadingProvider, setOauthLoadingProvider] = useState<'openrouter' | 'nanogpt' | null>(null);
  const [oauthNotice, setOauthNotice] = useState<{ kind: 'success' | 'error' | 'info'; text: string } | null>(null);
  const [ollamaDetecting, setOllamaDetecting] = useState(false);
  const [ollamaDetection, setOllamaDetection] = useState<OllamaDetectionResult | null>(null);
  const [transportInfo, setTransportInfo] = useState<SecureTransportInfo | null>(null);
  const [pingTesting, setPingTesting] = useState(false);
  const [pingResult, setPingResult] = useState<PingResult | null>(null);

  const FALLBACK_AI_PROVIDERS = ['openrouter', 'nanogpt', 'ollama', 'gemini', 'groq', 'deepseek', 'custom'] as const;

  const isProviderConfiguredFromValues = (
    provId: string,
    vals: {
      openrouterKey?: string;
      nanogptKey?: string;
      ollamaModelVal?: string;
      ollamaAvailable?: boolean;
      geminiKey?: string;
      groqKey?: string;
      deepseekKey?: string;
      customUrlVal?: string;
      customKeyVal?: string;
    }
  ): boolean => {
    switch (provId) {
      case 'openrouter':
        return Boolean(vals.openrouterKey?.trim());
      case 'nanogpt':
        return Boolean(vals.nanogptKey?.trim());
      case 'ollama':
        return Boolean(vals.ollamaAvailable || vals.ollamaModelVal?.trim());
      case 'gemini':
        return Boolean(vals.geminiKey?.trim());
      case 'groq':
        return Boolean(vals.groqKey?.trim());
      case 'deepseek':
        return Boolean(vals.deepseekKey?.trim());
      case 'custom':
        return Boolean(vals.customUrlVal?.trim() || vals.customKeyVal?.trim());
      default:
        return false;
    }
  };

  const deriveInitialProviderOrder = (s: {
    provider?: string;
    provider_order?: string;
    openrouter_api_key?: string;
    nanogpt_api_key?: string;
    ollama_model?: string;
    gemini_api_key?: string;
    groq_api_key?: string;
    deepseek_api_key?: string;
    custom_url?: string;
    custom_api_key?: string;
  }): string[] => {
    const rawOrder = (s.provider_order || '')
      .split(',')
      .map((item) => item.trim().toLowerCase())
      .filter((item): item is string =>
        Boolean(item) && (FALLBACK_AI_PROVIDERS as readonly string[]).includes(item)
      );
    if (rawOrder.length > 0) {
      return Array.from(new Set(rawOrder));
    }

    const derived: string[] = [];
    const vals = {
      openrouterKey: s.openrouter_api_key,
      nanogptKey: s.nanogpt_api_key,
      ollamaModelVal: s.ollama_model,
      geminiKey: s.gemini_api_key,
      groqKey: s.groq_api_key,
      deepseekKey: s.deepseek_api_key,
      customUrlVal: s.custom_url,
      customKeyVal: s.custom_api_key,
    };
    const primary = (s.provider || '').trim().toLowerCase();
    if (primary && (FALLBACK_AI_PROVIDERS as readonly string[]).includes(primary) && isProviderConfiguredFromValues(primary, vals)) {
      derived.push(primary);
    }
    for (const candidate of FALLBACK_AI_PROVIDERS) {
      if (!derived.includes(candidate) && isProviderConfiguredFromValues(candidate, vals)) {
        derived.push(candidate);
      }
    }
    return derived;
  };

  const applyProviderOrder = async (
    nextOrder: string[],
    overridePrimary?: string,
    persist = true,
    keyOverrides?: { openrouterApiKey?: string; nanogptApiKey?: string }
  ) => {
    const deduped = Array.from(
      new Set(
        nextOrder
          .map((item) => item.trim().toLowerCase())
          .filter((item) => (FALLBACK_AI_PROVIDERS as readonly string[]).includes(item))
      )
    );
    providerOrderRef.current = deduped;
    setProviderOrder(deduped);

    const nextPrimary = overridePrimary || deduped[0] || provider;
    if (overridePrimary || (deduped.length > 0 && deduped[0] !== provider)) {
      setProvider(nextPrimary);
    }

    if (persist) {
      try {
        await saveSettings(
          nextPrimary,
          shortcut,
          sarvamApiKey,
          groqApiKey,
          deepseekApiKey,
          customUrl,
          customModel,
          customApiKey,
          assemblyaiApiKey,
          voiceProvider,
          geminiApiKey,
          keyOverrides?.openrouterApiKey !== undefined ? keyOverrides.openrouterApiKey : openrouterApiKey,
          keyOverrides?.nanogptApiKey !== undefined ? keyOverrides.nanogptApiKey : nanogptApiKey,
          ollamaModel,
          deduped.join(',')
        );
      } catch (err) {
        console.error('Failed to save provider fallback order:', err);
      }
    }
  };

  const ensureProviderInOrder = (provId: string, makePrimary = false): string[] => {
    const clean = provId.trim().toLowerCase();
    const current = providerOrderRef.current;
    let next: string[];
    if (makePrimary) {
      next = [clean, ...current.filter((p) => p !== clean)];
    } else if (current.includes(clean)) {
      next = current;
    } else {
      next = [...current, clean];
    }
    providerOrderRef.current = next;
    setProviderOrder(next);
    return next;
  };

  const moveProviderInOrder = (index: number, delta: -1 | 1) => {
    const current = [...providerOrderRef.current];
    const target = index + delta;
    if (target < 0 || target >= current.length) return;
    const [moved] = current.splice(index, 1);
    current.splice(target, 0, moved);
    applyProviderOrder(current, current[0]);
  };

  const removeProviderFromOrder = (provId: string) => {
    const current = providerOrderRef.current.filter((p) => p !== provId);
    const nextPrimary = current[0] || provider;
    applyProviderOrder(current, nextPrimary);
  };

  // Agent 1: Computer-Use / Actuator
  const [agent1Model, setAgent1Model] = useState<string>(() => {
    return localStorage.getItem('blinky_agent1_model') || 'qwen/qwen3.8-27b';
  });
  const [agent1SearchQuery, setAgent1SearchQuery] = useState<string>('');
  const [isAgent1SearchOpen, setIsAgent1SearchOpen] = useState<boolean>(false);
  const [showAgent1Config, setShowAgent1Config] = useState<boolean>(false);
  const [agent1ModelsList, setAgent1ModelsList] = useState<DynamicModelItem[]>(DEFAULT_GROQ_CATALOG);
  const [agent1ModelsLoading, setAgent1ModelsLoading] = useState<boolean>(false);
  const agent1FetchSeqRef = useRef<number>(0);

  const updateAgent1Model = (newModel: string) => {
    const clean = newModel.trim();
    if (!clean) return;
    const prov = provider.toLowerCase().trim();
    setAgent1Model(clean);
    localStorage.setItem('blinky_agent1_model', clean);
    localStorage.setItem(`blinky_model_${prov}`, clean);
    if (prov === 'custom') {
      void updateCustomModel(clean);
    } else if (prov === 'ollama') {
      setOllamaModel(clean);
      const nextOrder = ensureProviderInOrder('ollama', providerOrderRef.current.length === 0);
      void saveSettings(
        provider,
        shortcut,
        sarvamApiKey,
        groqApiKey,
        deepseekApiKey,
        customUrl,
        customModel,
        customApiKey,
        assemblyaiApiKey,
        voiceProvider,
        geminiApiKey,
        openrouterApiKey,
        nanogptApiKey,
        clean,
        nextOrder.join(',')
      );
    } else if (prov === 'openrouter') {
      const nextOrder = ensureProviderInOrder('openrouter', providerOrderRef.current.length === 0);
      void saveSettings(
        provider,
        shortcut,
        sarvamApiKey,
        groqApiKey,
        deepseekApiKey,
        customUrl,
        customModel,
        customApiKey,
        assemblyaiApiKey,
        voiceProvider,
        geminiApiKey,
        openrouterApiKey,
        nanogptApiKey,
        ollamaModel,
        nextOrder.join(',')
      );
    } else if (prov === 'nanogpt') {
      const nextOrder = ensureProviderInOrder('nanogpt', providerOrderRef.current.length === 0);
      void saveSettings(
        provider,
        shortcut,
        sarvamApiKey,
        groqApiKey,
        deepseekApiKey,
        customUrl,
        customModel,
        customApiKey,
        assemblyaiApiKey,
        voiceProvider,
        geminiApiKey,
        openrouterApiKey,
        nanogptApiKey,
        ollamaModel,
        nextOrder.join(',')
      );
    }
  };

  const refreshAgent1Models = async (
    prov = provider,
    gKey = groqApiKey,
    dKey = deepseekApiKey,
    cUrl = customUrl,
    cKey = customApiKey,
    orKey = openrouterApiKey,
    ngKey = nanogptApiKey,
  ) => {
    const seq = ++agent1FetchSeqRef.current;
    setAgent1ModelsLoading(true);
    const key =
      prov === 'groq'
        ? gKey
        : prov === 'deepseek'
        ? dKey
        : prov === 'openrouter'
        ? orKey
        : prov === 'nanogpt'
        ? ngKey
        : prov === 'custom'
        ? cKey
        : '';
    try {
      const res = await fetchDynamicModels(prov, key, cUrl);
      if (seq === agent1FetchSeqRef.current && res.models && res.models.length > 0) {
        setAgent1ModelsList(res.models);
      }
    } catch (e) {
      console.warn('Failed to fetch Agent 1 models dynamically:', e);
    } finally {
      if (seq === agent1FetchSeqRef.current) {
        setAgent1ModelsLoading(false);
      }
    }
  };

  // Agent 2: Knowledge & RAG (Gemini) Model Configuration & Search
  const [geminiModel, setGeminiModel] = useState<string>(() => {
    return localStorage.getItem('blinky_gemini_model') || 'gemini-2.5-flash';
  });
  const [level2Provider, setLevel2Provider] = useState<string>(() => {
    return localStorage.getItem('blinky_level2_provider') || 'gemini';
  });
  const [geminiApiKey, setGeminiApiKey] = useState<string>(() => {
    return localStorage.getItem('blinky_gemini_api_key') || '';
  });
  const [geminiSearchQuery, setGeminiSearchQuery] = useState<string>('');
  const [isGeminiSearchOpen, setIsGeminiSearchOpen] = useState<boolean>(false);
  const [showGeminiConfig, setShowGeminiConfig] = useState<boolean>(false);
  const [geminiModelsList, setGeminiModelsList] = useState<DynamicModelItem[]>(DEFAULT_GEMINI_CATALOG);
  const [geminiModelsLoading, setGeminiModelsLoading] = useState<boolean>(false);
  const geminiFetchSeqRef = useRef<number>(0);
  const [settingsTab, setSettingsTab] = useState<'ai' | 'mobile' | 'shortcuts' | 'about'>('ai');

  const updateLevel2Provider = (newProv: string) => {
    const clean = newProv.toLowerCase().trim();
    setLevel2Provider(clean);
    localStorage.setItem('blinky_level2_provider', clean);
    void refreshGeminiModels(clean);
  };

  const updateGeminiModel = (newModel: string) => {
    const clean = newModel.trim();
    if (!clean) return;
    setGeminiModel(clean);
    localStorage.setItem('blinky_gemini_model', clean);
  };

  const updateGeminiApiKey = (newKey: string) => {
    setGeminiApiKey(newKey);
    localStorage.setItem('blinky_gemini_api_key', newKey);
    const nextOrder = newKey.trim().length > 4
      ? ensureProviderInOrder('gemini', providerOrderRef.current.length === 0)
      : providerOrderRef.current;
    const nextPrimary = nextOrder[0] || provider;
    if (nextOrder.length > 0 && nextPrimary !== provider && nextOrder[0] === 'gemini') {
      setProvider('gemini');
    }
    void saveSettings(
      nextPrimary,
      shortcut,
      sarvamApiKey,
      groqApiKey,
      deepseekApiKey,
      customUrl,
      customModel,
      customApiKey,
      assemblyaiApiKey,
      voiceProvider,
      newKey,
      openrouterApiKey,
      nanogptApiKey,
      ollamaModel,
      nextOrder.join(',')
    ).catch((err) => console.error('Failed to save Gemini API key to .env:', err));
    if (newKey.trim().length > 10) {
      void refreshGeminiModels(newKey);
    }
  };

  const refreshGeminiModels = async (key = geminiApiKey) => {
    const seq = ++geminiFetchSeqRef.current;
    setGeminiModelsLoading(true);
    try {
      const res = await fetchDynamicModels('gemini', key);
      if (seq === geminiFetchSeqRef.current && res.models && res.models.length > 0) {
        setGeminiModelsList(res.models);
      }
    } catch (e) {
      console.warn('Failed to fetch Gemini models dynamically:', e);
    } finally {
      if (seq === geminiFetchSeqRef.current) {
        setGeminiModelsLoading(false);
      }
    }
  };

  const handleTestPing = async (prov: string, key: string, model?: string, url?: string) => {
    setPingTesting(true);
    setPingResult(null);
    try {
      const res = await pingModel(prov, key, model, url);
      setPingResult(res);
    } catch (e: any) {
      setPingResult({
        ok: false,
        provider: prov,
        model: model || 'unknown',
        latency_ms: 0,
        status_code: 0,
        error: e?.message || 'Ping failed',
      });
    } finally {
      setPingTesting(false);
    }
  };
  const sarvamApiKeyRef = useRef('');

  useEffect(() => {
    sarvamApiKeyRef.current = sarvamApiKey;
  }, [sarvamApiKey]);

  useEffect(() => {
    assemblyaiApiKeyRef.current = assemblyaiApiKey;
  }, [assemblyaiApiKey]);

  useEffect(() => {
    voiceProviderRef.current = voiceProvider;
  }, [voiceProvider]);

  useEffect(() => {
    async function loadInitialSettings() {
      try {
        const s = await getSettings();
        if (s.provider) setProvider(s.provider);
        if (s.shortcut) setShortcut(s.shortcut);
        if (s.voice_provider === 'sarvam' || s.voice_provider === 'assemblyai') {
          setVoiceProvider(s.voice_provider);
          voiceProviderRef.current = s.voice_provider;
        } else {
          const cached = localStorage.getItem('blinky_voice_provider') as 'assemblyai' | 'sarvam' | null;
          if (cached === 'sarvam' || cached === 'assemblyai') {
            setVoiceProvider(cached);
            voiceProviderRef.current = cached;
          }
        }
        if (s.sarvam_api_key) {
          setSarvamApiKey(s.sarvam_api_key);
          sarvamApiKeyRef.current = s.sarvam_api_key;
        }
        if (s.assemblyai_api_key) {
          setAssemblyaiApiKey(s.assemblyai_api_key);
          assemblyaiApiKeyRef.current = s.assemblyai_api_key;
        } else if (defaultAaiKey) {
          setAssemblyaiApiKey(defaultAaiKey);
          assemblyaiApiKeyRef.current = defaultAaiKey;
        }
        if (s.groq_api_key) setGroqApiKey(s.groq_api_key);
        if (s.deepseek_api_key) setDeepseekApiKey(s.deepseek_api_key);
        if (s.gemini_api_key) {
          setGeminiApiKey(s.gemini_api_key);
          localStorage.setItem('blinky_gemini_api_key', s.gemini_api_key);
        }
        if (s.openrouter_api_key) setOpenrouterApiKey(s.openrouter_api_key);
        if (s.nanogpt_api_key) setNanogptApiKey(s.nanogpt_api_key);
        if (s.ollama_model) setOllamaModel(s.ollama_model);
        if (s.ollama_secondary_model) {
          setOllamaSecondaryModel(s.ollama_secondary_model);
          localStorage.setItem('blinky_ollama_secondary_model', s.ollama_secondary_model);
        }
        if (s.custom_url) setCustomUrl(s.custom_url);
        if (s.custom_model) {
          setCustomModel(s.custom_model);
          if (s.provider === 'custom') setAgent1Model(s.custom_model);
        }
        if (s.custom_api_key) setCustomApiKey(s.custom_api_key);

        const initialOrder = deriveInitialProviderOrder(s);
        providerOrderRef.current = initialOrder;
        setProviderOrder(initialOrder);

        const prov = s.provider || 'groq';
        void refreshAgent1Models(
          prov,
          s.groq_api_key,
          s.deepseek_api_key,
          s.custom_url,
          s.custom_api_key,
          s.openrouter_api_key || '',
          s.nanogpt_api_key || ''
        );
        void refreshGeminiModels(s.gemini_api_key || geminiApiKey);
        void handleDetectOllama(false);
      } catch (err) {
        console.error('Failed to load initial settings in CommandBar:', err);
      }
    }
    void loadInitialSettings();
  }, []);

  useEffect(() => {
    void getSecureTransportInfo()
      .then(setTransportInfo)
      .catch(() => setTransportInfo(null));
  }, []);

  // Workflow-save prompt (emitted by the agent loop after a successful task)

  const [recipePrompt, setRecipePrompt] = useState<{ recipe_id: string; preview: string[]; intent: string } | null>(null);
  const [recipeBusy, setRecipeBusy] = useState(false);

  // WhatsApp connection states
  const [waBackendUrl, setWaBackendUrl] = useState('http://localhost:3000');
  const [waStatus, setWaStatus] = useState<'loading' | 'disconnected' | 'qr' | 'connected' | 'error'>('loading');
  const [waQr, setWaQr] = useState('');
  const [waError, setWaError] = useState('');
  const [isWaActionLoading, setIsWaActionLoading] = useState(false);
  const [showWaModal, setShowWaModal] = useState(false);
  const waCanvasRef = useRef<HTMLCanvasElement | null>(null);

  // Mobile pairing (QR) states
  const [showMobileModal, setShowMobileModal] = useState(false);
  const [pairingPayload, setPairingPayload] = useState<MobilePairingPayload | null>(null);
  const [pairingIp, setPairingIp] = useState('');
  const [pairingLoading, setPairingLoading] = useState(false);
  const [pairingError, setPairingError] = useState('');
  const mobileCanvasRef = useRef<HTMLCanvasElement | null>(null);

  const SESSION_ID = 'blinky-default-session';
  const PORTS_TO_SCAN = [3000, 3001, 3002, 3003, 3004, 3005];

  const findWaBackendUrl = async (): Promise<string> => {
    for (const port of PORTS_TO_SCAN) {
      const url = `http://localhost:${port}`;
      try {
        const res = await fetch(`${url}/api/sessions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sessionId: SESSION_ID })
        });
        if (res.ok || res.status === 400) {
          return url;
        }
      } catch (e) {
        // ignore
      }
    }
    return 'http://localhost:3000';
  };

  const connectWhatsApp = async (backendUrl = waBackendUrl) => {
    setIsWaActionLoading(true);
    setWaError('');
    try {
      const res = await fetch(`${backendUrl}/api/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: SESSION_ID })
      });
      if (res.ok) {
        const statusRes = await fetch(`${backendUrl}/api/status`, {
          headers: { 'X-Session-Id': SESSION_ID }
        });
        if (statusRes.ok) {
          const data = await statusRes.json();
          setWaStatus(data.status);
          setWaQr(data.qr || '');
        }
      } else {
        const data = await res.json().catch(() => ({}));
        setWaError(data.error || 'Failed to initialize session');
        setWaStatus('error');
      }
    } catch (err) {
      setWaError('Server communication error');
      setWaStatus('error');
    } finally {
      setIsWaActionLoading(false);
    }
  };

  const logoutWhatsApp = async () => {
    setIsWaActionLoading(true);
    setWaError('');
    try {
      const res = await fetch(`${waBackendUrl}/api/logout`, {
        method: 'POST',
        headers: {
          'X-Session-Id': SESSION_ID,
          'Content-Type': 'application/json'
        }
      });
      if (res.ok) {
        setWaStatus('loading');
        setWaQr('');
      } else {
        const data = await res.json().catch(() => ({}));
        setWaError(data.error || 'Failed to logout');
      }
    } catch (err) {
      setWaError('Server communication error');
    } finally {
      setIsWaActionLoading(false);
    }
  };

  // Discover WhatsApp backend port on mount
  useEffect(() => {
    let active = true;

    async function discover() {
      const url = await findWaBackendUrl();
      if (!active) return;
      setWaBackendUrl(url);
      void connectWhatsApp(url);
    }

    void discover();
    return () => {
      active = false;
    };
  }, []);

  // Mobile pairing: load payload (LAN IPs + token) for the Connect-Mobile QR.
  const loadPairingPayload = async () => {
    setPairingLoading(true);
    setPairingError('');
    try {
      const payload = await getMobilePairingPayload();
      setPairingPayload(payload);
      setPairingIp((current) => (
        current && payload.ips.includes(current) ? current : (payload.ips[0] ?? '')
      ));
    } catch (err) {
      setPairingError(err instanceof Error ? err.message : 'Could not load pairing info. Is the desktop backend running?');
    } finally {
      setPairingLoading(false);
    }
  };

  const openMobileModal = () => {
    setShowMobileModal(true);
    void loadPairingPayload();
  };

  const handleRegenerateToken = async () => {
    setPairingLoading(true);
    setPairingError('');
    try {
      await regenerateRemoteToken();
      await loadPairingPayload();
    } catch (err) {
      setPairingError(err instanceof Error ? err.message : 'Could not regenerate token.');
    } finally {
      setPairingLoading(false);
    }
  };

  // Compact JSON the mobile app scans: full credentials for one-scan connect.
  const pairingQrText = pairingPayload && pairingIp
    ? JSON.stringify({
      v: 1,
      ip: pairingIp,
      ws: pairingPayload.ws_port,
      disc: pairingPayload.discovery_port,
      token: pairingPayload.token,
      pin: pairingPayload.certificate_pin,
      mode: pairingPayload.mode,
    })
    : '';

  // Keep WhatsApp status fresh so startup state and logout state update without user interaction.
  useEffect(() => {
    let active = true;
    const fetchStatus = async () => {
      try {
        const res = await fetch(`${waBackendUrl}/api/status`, {
          headers: { 'X-Session-Id': SESSION_ID }
        });
        if (!active) return;
        if (res.ok) {
          const data = await res.json();
          setWaStatus(data.status);
          setWaQr(data.qr || '');
          setWaError('');
        } else {
          if (res.status === 404) {
            setWaStatus('disconnected');
          } else {
            const data = await res.json().catch(() => ({}));
            setWaError(data.error || `HTTP error ${res.status}`);
            setWaStatus('error');
          }
        }
      } catch (err) {
        if (!active) return;
        setWaStatus('disconnected');
      }
    };

    void fetchStatus();
    const interval = setInterval(fetchStatus, 3000);

    return () => {
      active = false;
      clearInterval(interval);
    };
  }, [showSettings, showWaModal, waBackendUrl]);

  // Draw QR code to canvas
  useEffect(() => {
    if (waStatus === 'qr' && waQr && waCanvasRef.current) {
      QRCode.toCanvas(
        waCanvasRef.current,
        waQr,
        {
          width: 180,
          margin: 2,
          color: {
            dark: '#140f13',
            light: '#ffffff'
          }
        },
        (error) => {
          if (error) console.error('Failed to render QR Code:', error);
        }
      );
    }
  }, [waStatus, waQr]);

  // Draw mobile-pairing QR code to canvas
  useEffect(() => {
    if ((showMobileModal || (showSettings && settingsTab === 'mobile')) && pairingQrText && mobileCanvasRef.current) {
      QRCode.toCanvas(
        mobileCanvasRef.current,
        pairingQrText,
        {
          width: 180,
          margin: 2,
          color: {
            dark: '#140f13',
            light: '#ffffff'
          }
        },
        (error) => {
          if (error) console.error('Failed to render pairing QR Code:', error);
        }
      );
    }
  }, [showMobileModal, showSettings, settingsTab, pairingQrText]);

  useEffect(() => {
    if (showSettings && settingsTab === 'mobile' && !pairingPayload && !pairingLoading) {
      void loadPairingPayload();
    }
  }, [showSettings, settingsTab, pairingPayload, pairingLoading]);

  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const audioChunksRef = useRef<Blob[]>([]);
  const [isRecording, setIsRecording] = useState(false);
  const isRecordingRef = useRef(false);
  const [isTranscribing, setIsTranscribing] = useState(false);
  const [isSpeaking, setIsSpeaking] = useState(false);

  const currentAudioRef = useRef<HTMLAudioElement | null>(null);
  const lastQueryRef = useRef<string>('');
  const completedTargetsRef = useRef<string[]>([]);
  const completedInstructionsRef = useRef<string[]>([]);
  const failedTargetsRef = useRef<string[]>([]);
  const failedRefsRef = useRef<string[]>([]);
  const currentGuideStepsRef = useRef<any[]>([]);
  const lastTutorResultRef = useRef<any>(null);
  const workflowStartedWithReadbackRef = useRef(false);
  const conversationHistoryRef = useRef<TutorConversationMessage[]>([]);
  const runIdRef = useRef(0);
  const cancelledRunIdsRef = useRef<Set<number>>(new Set());
  const activeWorkerRunIdRef = useRef<string | null>(null);
  const latestTranscriptRef = useRef<string>('');
  const isStartingRecordingRef = useRef(false);

  // WebTransport and WebSocket streaming refs
  const sttStreamRef = useRef<SarvamSpeechToTextStream | null>(null);
  const ttsStreamRef = useRef<SarvamTextToSpeechStream | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const nextPlayTimeRef = useRef<number>(0);
  const activeSourcesRef = useRef<AudioBufferSourceNode[]>([]);
  const transportManagerRef = useRef<AdaptiveTransportManager | null>(null);
  const transportStateRef = useRef<'WEBTRANSPORT' | 'WEBSOCKET'>('WEBTRANSPORT');
  const ttsAnalyserRef = useRef<AnalyserNode | null>(null);

  // TTS Streaming state
  const speechBufferRef = useRef<string>('');
  const ttsTextQueueRef = useRef<{ text: string, isHidden?: boolean, startWordIdx?: number, wordsCount?: number }[]>([]);
  const ttsAudioQueueRef = useRef<string[]>([]);
  const isFetchingTtsRef = useRef<boolean>(false);
  const isPlayingTtsRef = useRef<boolean>(false);
  const hasStreamedTtsRef = useRef<boolean>(false);

  const [activeWordIndex, setActiveWordIndex] = useState<number>(-1);
  const wordTimersRef = useRef<number[]>([]);
  const spokenWordsAccumulatorRef = useRef<number>(0);

  const pushToTtsQueue = (text: string, isHidden?: boolean) => {
    const cleanSentence = text.trim();
    if (!cleanSentence) return;

    const wordsCount = cleanSentence.split(/\s+/).filter(Boolean).length;
    const startWordIdx = spokenWordsAccumulatorRef.current;
    spokenWordsAccumulatorRef.current += wordsCount;

    ttsTextQueueRef.current.push({
      text: cleanSentence,
      isHidden,
      startWordIdx,
      wordsCount
    });
  };

  const rememberCompletedStep = (targetText?: string, instruction?: string, plannedTarget?: string) => {
    const cleanTarget = targetText?.trim();
    const cleanInstruction = instruction?.trim();
    const cleanPlanned = plannedTarget?.trim();

    if (cleanTarget && !completedTargetsRef.current.includes(cleanTarget)) {
      completedTargetsRef.current = [...completedTargetsRef.current, cleanTarget];
    }
    if (cleanPlanned && !completedTargetsRef.current.includes(cleanPlanned)) {
      completedTargetsRef.current = [...completedTargetsRef.current, cleanPlanned];
    }

    if (cleanInstruction && !completedInstructionsRef.current.includes(cleanInstruction)) {
      completedInstructionsRef.current = [...completedInstructionsRef.current, cleanInstruction];
    }
  };

  const rememberFailedStep = (targetText?: string, ref?: string) => {
    const cleanTarget = targetText?.trim();
    const cleanRef = ref?.trim();

    if (cleanTarget && !failedTargetsRef.current.includes(cleanTarget)) {
      failedTargetsRef.current = [...failedTargetsRef.current, cleanTarget];
    }

    if (cleanRef && !failedRefsRef.current.includes(cleanRef)) {
      failedRefsRef.current = [...failedRefsRef.current, cleanRef];
    }
  };

  const stopSpeaking = () => {
    if (currentAudioRef.current) {
      currentAudioRef.current.pause();
      currentAudioRef.current = null;
    }
    if (assemblyaiAudioSourceRef.current) {
      try {
        assemblyaiAudioSourceRef.current.stop();
      } catch { }
      assemblyaiAudioSourceRef.current = null;
    }
    activeSourcesRef.current.forEach((source) => {
      try {
        source.stop();
      } catch { }
    });
    activeSourcesRef.current = [];
    if (ttsStreamRef.current) {
      ttsStreamRef.current.disconnect();
      ttsStreamRef.current = null;
    }

    // Clear word highlight timers
    wordTimersRef.current.forEach((timerId) => clearTimeout(timerId));
    wordTimersRef.current = [];
    setActiveWordIndex(-1);
    spokenWordsAccumulatorRef.current = 0;

    ttsTextQueueRef.current = [];
    ttsAudioQueueRef.current = [];
    isFetchingTtsRef.current = false;
    isPlayingTtsRef.current = false;
    speechBufferRef.current = '';
    nextPlayTimeRef.current = 0;

    setIsSpeaking(false);
    setIsTtsActive(false);
  };

  // Initialize Adaptive Transport Manager when API key is loaded
  useEffect(() => {
    if (sarvamApiKey) {
      const wtUrl = import.meta.env.VITE_SARVAM_GATEWAY_WT_URL || 'wt://gateway.blinky.internal/sarvam-stream';
      const wsUrl = `wss://api.sarvam.ai/speech-to-text-stream?api-subscription-key=${encodeURIComponent(sarvamApiKey)}`;

      transportManagerRef.current = new AdaptiveTransportManager(
        wtUrl,
        wsUrl,
        sarvamApiKey,
        (state) => {
          transportStateRef.current = state;
          console.log(`Adaptive network engine transitioned to: ${state}`);
        }
      );
      void transportManagerRef.current.reEvaluateConnection();
    }
  }, [sarvamApiKey]);

  // Cleanup audio and streams on unmount
  useEffect(() => {
    return () => {
      if (currentAudioRef.current) {
        currentAudioRef.current.pause();
      }
      activeSourcesRef.current.forEach((source) => {
        try {
          source.stop();
        } catch { }
      });
      if (ttsStreamRef.current) {
        ttsStreamRef.current.disconnect();
      }
      if (sttStreamRef.current) {
        sttStreamRef.current.disconnect();
      }
    };
  }, []);

  // Use a ref to avoid stale closure for the fetch queue function
  const processTtsFetchQueueRef = useRef<() => void>(() => { });

  // Listen for real-time status and streaming chunks from python worker
  useEffect(() => {
    let unlistenStatus: Promise<any>;
    let unlistenChunk: Promise<any>;

    unlistenStatus = listen<{ phase: string; message: string }>('blinky://tutor-status', (event) => {
      setStatus(event.payload.message);
    });

    // Workflow-save prompt from the agent loop
    const unlistenRecipe = listen<{ recipe_id: string; preview: string[]; intent: string }>(
      'blinky://recipe-prompt',
      (event) => {
        setRecipePrompt(event.payload);
      }
    );

    unlistenChunk = listen<{ message: string }>('blinky://tutor-chunk', (event) => {
      const msg = event.payload.message;
      setStatus((prev) => {
        if (
          prev === 'Thinking...' ||
          prev === 'Reading the screen...' ||
          prev === 'Synthesizing streamed answer...' ||
          prev === 'Answering directly from your pre-trained knowledge base...' ||
          prev.startsWith('Searching SearXNG') ||
          prev.startsWith('Fetching content') ||
          prev.startsWith('Cleaning and filtering')
        ) {
          return msg;
        }
        return prev + msg;
      });
    });

    return () => {
      void unlistenStatus.then((dispose) => dispose());
      void unlistenChunk.then((dispose) => dispose());
      void unlistenRecipe.then((dispose) => dispose());
    };
  }, []);

  // Callbacks refs to avoid stale closures in WebSockets
  const onTranscriptRef = useRef<(transcript: string, isFinal: boolean) => void>(() => { });
  const onAudioChunkRef = useRef<(base64Audio: string) => void>(() => { });

  // Update refs on every render
  onTranscriptRef.current = (transcript, isFinal) => {
    const cleanText = (transcript || '').trim();
    if (cleanText) {
      setQuestion(cleanText);
      latestTranscriptRef.current = cleanText;
      if (isFinal) {
        setStatus(`Searching for: "${cleanText}"`);
        stopRecording();
        void executeTutor(cleanText, true);
      }
    }
  };

  onAudioChunkRef.current = async (base64Audio) => {
    if (!audioCtxRef.current) return;
    const binary = atob(base64Audio);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }

    try {
      let audioBuffer: AudioBuffer;
      try {
        audioBuffer = await audioCtxRef.current.decodeAudioData(bytes.buffer.slice(0));
      } catch (decodeErr) {
        const isMp3 = bytes.length >= 3 && (
          (bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) ||
          (bytes[0] === 0xFF && (bytes[1] & 0xE0) === 0xE0)
        );
        if (isMp3) {
          throw new Error('Failed to decode MP3 data: ' + (decodeErr instanceof Error ? decodeErr.message : String(decodeErr)));
        }
        const validByteLength = bytes.buffer.byteLength - (bytes.buffer.byteLength % 2);
        const int16Array = new Int16Array(bytes.buffer, 0, validByteLength / 2);
        const float32Array = new Float32Array(int16Array.length);
        for (let i = 0; i < int16Array.length; i++) {
          float32Array[i] = int16Array[i] / 32768.0;
        }
        audioBuffer = audioCtxRef.current.createBuffer(1, float32Array.length, 16000);
        audioBuffer.getChannelData(0).set(float32Array);
      }

      const source = audioCtxRef.current.createBufferSource();
      source.buffer = audioBuffer;
      if (!ttsAnalyserRef.current) {
        ttsAnalyserRef.current = audioCtxRef.current.createAnalyser();
        ttsAnalyserRef.current.connect(audioCtxRef.current.destination);
      }
      source.connect(ttsAnalyserRef.current);

      const startTime = Math.max(audioCtxRef.current.currentTime, nextPlayTimeRef.current);
      source.start(startTime);
      nextPlayTimeRef.current = startTime + audioBuffer.duration;
      activeSourcesRef.current.push(source);

      source.onended = () => {
        activeSourcesRef.current = activeSourcesRef.current.filter((s) => s !== source);
        if (activeSourcesRef.current.length === 0) {
          setIsSpeaking(false);
        }
      };
    } catch (e) {
      console.error('Failed to decode incoming voice buffer:', e);
    }
  };

  const processTtsFetchQueue = async () => {
  };

  // Update ref so useEffect closure always uses the latest state
  processTtsFetchQueueRef.current = processTtsFetchQueue;

  const processTtsPlayQueue = async () => {
  };

  const speakText = async (summaryText: string, stepsList: any[], options: { includeSteps?: boolean } = {}) => {
  };

  const speakResponse = () => {
  };

  useEffect(() => {
    let rafId: number;
    const loop = () => {
      if (isSpeaking && ttsAnalyserRef.current && glowContainerRef.current) {
        const dataArray = new Uint8Array(ttsAnalyserRef.current.frequencyBinCount);
        ttsAnalyserRef.current.getByteTimeDomainData(dataArray);
        let sum = 0;
        for (let i = 0; i < dataArray.length; i++) {
          const val = (dataArray[i] - 128) / 128;
          sum += val * val;
        }
        const rms = Math.sqrt(sum / dataArray.length);
        const normalizedVolume = Math.min(1, rms * 8); // Multiplier tunes glow sensitivity to TTS

        void emit('blinky://vad-update', { volume: normalizedVolume });

        rafId = requestAnimationFrame(loop);
      } else if (!isSpeaking && !isRecording) {
        void emit('blinky://vad-update', { volume: 0 });
      }
    };

    if (isSpeaking) {
      rafId = requestAnimationFrame(loop);
    }
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
    };
  }, [isSpeaking, isRecording]);

  const handleAudioTranscription = async (blob: Blob) => {
    const currentVP = voiceProviderRef.current;
    if (currentVP === 'assemblyai') {
      let aaiKey = assemblyaiApiKey || assemblyaiApiKeyRef.current;
      if (!aaiKey) {
        aaiKey = (import.meta as any).env?.VITE_ASSEMBLY_AI_API_KEY || '';
      }
      if (!aaiKey) {
        try {
          const s = await getSettings();
          if (s.assemblyai_api_key) {
            aaiKey = s.assemblyai_api_key;
            setAssemblyaiApiKey(s.assemblyai_api_key);
            assemblyaiApiKeyRef.current = s.assemblyai_api_key;
          }
        } catch { }
      }

      if (!aaiKey) {
        setStatus('Please set your AssemblyAI API Key in settings first.');
        void resumeWakeWord();
        return;
      }

      // Guard: don't send silence / empty clips to AssemblyAI.
      // Universal-3-Pro with language detection fails on these with
      // "language_detection cannot be performed on files with no spoken audio."
      if (!blob || blob.size < 15000) {
        setStatus('Could not hear anything clearly. Please speak louder and try again.');
        void resumeWakeWord();
        return;
      }

      setStatus('Transcribing with AssemblyAI Universal-3 Pro...');
      try {
        const transcript = await transcribeAudioWithAssemblyAI(blob, aaiKey);
        if (transcript) {
          setStatus(`Searching for: "${transcript}"`);
          void executeTutor(transcript, true);
          return;
        } else {
          setStatus('Could not hear anything clearly.');
          void resumeWakeWord();
          return;
        }
      } catch (err: any) {
        console.error('AssemblyAI transcription error:', err);
        const rawMsg = err?.message || String(err);
        // Map the known "no spoken audio" / language_detection failure to a friendly prompt.
        if (/no spoken audio|language_detection|nothing.*speech|empty/i.test(rawMsg)) {
          setStatus('No speech detected. Please speak clearly into the mic and try again.');
        } else {
          setStatus(`AssemblyAI STT error: ${rawMsg}`);
        }
        void resumeWakeWord();
        return;
      }
    }

    let transcribedText = '';
    const key = sarvamApiKey || sarvamApiKeyRef.current;
    if (key) {
      try {
        const formData = new FormData();
        formData.append('file', blob, 'query.webm');
        formData.append('model', 'saaras:v3');
        formData.append('language_code', 'en-IN');

        const res = await fetch('https://api.sarvam.ai/speech-to-text', {
          method: 'POST',
          headers: {
            'api-subscription-key': key,
          },
          body: formData,
        });

        if (res.ok) {
          const data = await res.json();
          transcribedText = data.transcript?.trim() || '';
        } else {
          let payload: any = {};
          try { payload = await res.json(); } catch { }
          console.warn('Sarvam STT failed, falling back to Groq Whisper:', getSarvamErrorMessage(payload, res.status));
        }
      } catch (err: any) {
        console.warn('Sarvam STT connection error, falling back to Groq Whisper:', err);
      }
    }

    // Fallback: Groq Whisper Large V3
    const gKey = groqApiKey || (import.meta as any).env?.VITE_GROQ_API_KEY;
    if (!transcribedText && gKey) {
      setStatus('Transcribing with Groq Whisper...');
      try {
        const groqFormData = new FormData();
        groqFormData.append('file', blob, 'query.webm');
        groqFormData.append('model', 'whisper-large-v3');
        groqFormData.append('response_format', 'json');

        const groqRes = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${gKey}`,
          },
          body: groqFormData,
        });

        if (groqRes.ok) {
          const gData = await groqRes.json();
          transcribedText = gData.text?.trim() || '';
        } else {
          const errBody = await groqRes.text();
          console.error(`Groq Whisper STT error (${groqRes.status}):`, errBody);
        }
      } catch (gErr: any) {
        console.error('Groq Whisper STT connection error:', gErr);
      }
    }

    if (transcribedText) {
      setStatus(`Searching for: "${transcribedText}"`);
      void executeTutor(transcribedText, true);
    } else {
      if (!key && !gKey) {
        setStatus('Please set your Sarvam AI or Groq API Key in settings first.');
      } else {
        setStatus('Could not hear anything clearly. Please check your mic and try again.');
      }
      void resumeWakeWord();
    }
  };

  const startRecording = async () => {
    if (isStartingRecordingRef.current) return;
    isStartingRecordingRef.current = true;

    const currentVP = voiceProviderRef.current;
    let aaiKey = assemblyaiApiKey || assemblyaiApiKeyRef.current;
    let key = sarvamApiKey || sarvamApiKeyRef.current;
    let gKey = groqApiKey || (import.meta as any).env?.VITE_GROQ_API_KEY || '';

    // If active provider is assemblyai but no key is present, auto-fallback to Sarvam or Groq
    let effectiveVP = currentVP;
    if (effectiveVP === 'assemblyai' && !aaiKey) {
      if (key) {
        effectiveVP = 'sarvam';
      } else if (gKey) {
        effectiveVP = 'sarvam'; // Will use Groq Whisper fallback in audio transcription
      } else {
        try {
          const s = await getSettings();
          if (s.assemblyai_api_key) {
            setAssemblyaiApiKey(s.assemblyai_api_key);
            assemblyaiApiKeyRef.current = s.assemblyai_api_key;
            aaiKey = s.assemblyai_api_key;
          } else if (s.sarvam_api_key) {
            setSarvamApiKey(s.sarvam_api_key);
            sarvamApiKeyRef.current = s.sarvam_api_key;
            key = s.sarvam_api_key;
            effectiveVP = 'sarvam';
          } else if (s.groq_api_key) {
            setGroqApiKey(s.groq_api_key);
            gKey = s.groq_api_key;
            effectiveVP = 'sarvam';
          }
        } catch { }
      }
    }

    if (effectiveVP === 'assemblyai' && !aaiKey) {
      if (!key && !gKey) {
        setStatus('Please set your AssemblyAI, Sarvam, or Groq API Key in settings first.');
        isStartingRecordingRef.current = false;
        return;
      }
    } else if (effectiveVP === 'sarvam' && !key && !gKey) {
      setStatus('Please set your Sarvam AI or Groq API Key in settings first.');
      isStartingRecordingRef.current = false;
      return;
    }

    await pauseWakeWord();
    await new Promise(resolve => setTimeout(resolve, 300));
    void showOverlay();

    // Ensure AudioContext is initialized before starting recording (e.g. on hotkey first start)
    try {
      if (!audioCtxRef.current) {
        audioCtxRef.current = new (window.AudioContext || (window as any).webkitAudioContext)({ sampleRate: 16000 });
      } else if (audioCtxRef.current.state === 'suspended') {
        await audioCtxRef.current.resume();
      }
    } catch (ctxErr) {
      console.warn('AudioContext initialization note:', ctxErr);
    }

    let stream: MediaStream | null = null;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const mediaRecorder = new MediaRecorder(stream, { mimeType: 'audio/webm' });
      (mediaRecorderRef as any).current = mediaRecorder;

      const audioChunks: BlobPart[] = [];

      mediaRecorder.ondataavailable = (event) => {
        if (event.data.size > 0) {
          audioChunks.push(event.data);
        }
      };

      // Setup VAD using AudioContext
      if (!audioCtxRef.current) {
        audioCtxRef.current = new (window.AudioContext || (window as any).webkitAudioContext)({ sampleRate: 16000 });
      }
      if (audioCtxRef.current.state === 'suspended') {
        await audioCtxRef.current.resume();
      }
      const audioCtx = audioCtxRef.current;
      const source = audioCtx.createMediaStreamSource(stream);
      const processor = audioCtx.createScriptProcessor(4096, 1, 1);

      // Always use the realtime voice agent (thinks while you speak).
      if (currentVP === 'assemblyai' && aaiKey) {
        const agent = new AssemblyAIVoiceAgent({
          apiKey: aaiKey,
          onAgentAudio: (base64Audio) => {
            if (assemblyaiAudioSourceRef.current) {
              try { assemblyaiAudioSourceRef.current.stop(); } catch { }
            }
            setIsSpeaking(true);
            if (audioCtxRef.current) {
              const src = playPCM16Audio(audioCtxRef.current, base64Audio, 24000, ttsAnalyserRef.current || undefined);
              assemblyaiAudioSourceRef.current = src;
              src.onended = () => {
                setIsSpeaking(false);
              };
            }
          },
          onAgentTranscript: (text) => {
            setStatus(text);
            setSpokenStatus(text);
          },
          onUserTranscript: (text, isFinal) => {
            setQuestion(text);
            if (isFinal) {
              setStatus(`Heard: "${text}"`);
            }
          },
          onToolCall: async (callId, name, args) => {
            console.log(`AssemblyAI Voice Agent invoked tool: ${name}`, args);
            if (name === 'control_desktop') {
              const action = args.action || '';
              setStatus(`Blinky executing: "${action}"`);
              try {
                await executeTutor(action, false);
                return { status: 'success', message: `Completed desktop action: ${action}` };
              } catch (e: any) {
                return { status: 'error', message: e?.message || String(e) };
              }
            } else if (name === 'cancel_desktop_action') {
              stopCurrentRun();
              return { status: 'success', message: 'Cancelled desktop action.' };
            }
            return { status: 'unknown_tool' };
          },
          onTurnChange: (turn) => {
            if (turn === 'user') {
              if (assemblyaiAudioSourceRef.current) {
                try { assemblyaiAudioSourceRef.current.stop(); } catch { }
                assemblyaiAudioSourceRef.current = null;
              }
              setIsSpeaking(false);
            }
          },
          onError: (err) => {
            console.error('AssemblyAI Voice Agent error:', err);
          }
        });
        agent.connect();
        assemblyaiAgentRef.current = agent;
      }

      let hasSpoken = false;
      let silenceStartTime = 0;
      let silenceTimeoutTriggered = false;
      const SILENCE_THRESHOLD = 0.015;
      const SPEECH_THRESHOLD = 0.035;
      const SILENCE_DURATION_MS = 800;

      processor.onaudioprocess = (e) => {
        const inputData = e.inputBuffer.getChannelData(0);

        // Stream PCM16 chunk to active AssemblyAI connection
        const pcmChunk = floatTo16BitPCM(inputData);
        if (assemblyaiAgentRef.current?.isConnected) {
          assemblyaiAgentRef.current.sendAudioChunk(pcmChunk);
        } else if (assemblyaiSttRef.current?.isConnected) {
          assemblyaiSttRef.current.sendAudioChunk(pcmChunk);
        }

        let sum = 0;
        for (let i = 0; i < inputData.length; i++) {
          sum += inputData[i] * inputData[i];
        }
        const rms = Math.sqrt(sum / inputData.length);

        const normalizedVolume = Math.min(1, rms * 15);
        void emit('blinky://vad-update', { volume: normalizedVolume });

        if (rms > SPEECH_THRESHOLD) {
          if (!hasSpoken) {
            hasSpoken = true;
          }
          silenceStartTime = 0;
        } else if (hasSpoken && rms < SILENCE_THRESHOLD) {
          const now = Date.now();
          if (silenceStartTime === 0) {
            silenceStartTime = now;
          } else if (now - silenceStartTime > SILENCE_DURATION_MS) {
            if (!silenceTimeoutTriggered) {
              silenceTimeoutTriggered = true;
              console.log("VAD: Local silence timeout reached. Stopping recording and submitting query.");

              if ((mediaRecorderRef as any).current?.state === 'recording') {
                stopRecording();
              }
            }
          }
        }
      };

      source.connect(processor);
      processor.connect(audioCtx.destination);

      mediaRecorder.onstop = () => {
        if (stream) {
          stream.getTracks().forEach((track) => track.stop());
        }
        try { processor.disconnect(); source.disconnect(); } catch { }
        // If real-time stream did not execute, run audio transcription.
        // Skip the REST fallback when VAD never heard speech — this is what
        // previously produced "language_detection cannot be performed on
        // files with no spoken audio."
        if (!assemblyaiAgentRef.current?.isConnected && !assemblyaiSttRef.current?.isConnected) {
          if (!hasSpoken || audioChunks.length === 0) {
            setStatus('No speech detected. Please speak clearly into the mic and try again.');
            void resumeWakeWord();
            return;
          }
          const audioBlob = new Blob(audioChunks, { type: 'audio/webm' });
          void handleAudioTranscription(audioBlob);
        }
      };

      mediaRecorder.start();
      setIsRecording(true);
      setStatus(
        currentVP === 'assemblyai'
          ? assemblyaiVoiceMode === 'agent'
            ? '⚡ AssemblyAI Voice Agent Listening (Universal-3 Pro)...'
            : '🎙️ AssemblyAI Realtime STT Listening...'
          : '🎙️ Sarvam AI Listening... Click mic to stop.'
      );

      // Auto-stop after 12 seconds as a fallback
      setTimeout(() => {
        if (mediaRecorder.state === 'recording') {
          stopRecording();
        }
      }, 12000);

    } catch (err) {
      console.error('Error starting audio recording:', err);
      setStatus('Microphone access failed or was denied.');
      if (stream) {
        stream.getTracks().forEach((track) => track.stop());
      }
      void resumeWakeWord();
    } finally {
      isStartingRecordingRef.current = false;
    }
  };

  const stopRecording = () => {
    if (assemblyaiAgentRef.current) {
      assemblyaiAgentRef.current.disconnect();
      assemblyaiAgentRef.current = null;
    }
    if (assemblyaiSttRef.current) {
      assemblyaiSttRef.current.disconnect();
      assemblyaiSttRef.current = null;
    }
    if (mediaRecorderRef.current) {
      try {
        mediaRecorderRef.current.stop();
      } catch { }
      mediaRecorderRef.current = null;
      setIsRecording(false);

      void emit('blinky://vad-update', { volume: 0 });
    }
  };

  const toggleRecording = () => {
    if (!audioCtxRef.current) {
      audioCtxRef.current = new (window.AudioContext || (window as any).webkitAudioContext)({ sampleRate: 16000 });
    } else if (audioCtxRef.current.state === 'suspended') {
      void audioCtxRef.current.resume();
    }

    if (isRecording) {
      stopRecording();
    } else {
      stopSpeaking();
      void startRecording();
    }
  };

  function currentProgress(): TutorProgress {
    return {
      completed_targets: completedTargetsRef.current,
      completed_instructions: completedInstructionsRef.current,
      failed_targets: failedTargetsRef.current,
      failed_refs: failedRefsRef.current,
    };
  }

  async function executeTutor(
    queryText: string,
    shouldSpeakAfter: boolean,
    options: TutorRunOptions = {},
  ) {
    if (isRunningRef.current) return;
    isRunningRef.current = true;
    let effectiveQuery = queryText.trim().replace(/^(hey\s+)?blinky[\s,.:;!?]*/i, '').trim();
    if (attachedFiles.length > 0) {
      const pathsStr = attachedFiles.map((f) => f.path).join(', ');
      const prefix = `[Referenced Files: ${pathsStr}]`;
      if (!effectiveQuery.includes('[Referenced Files:')) {
        effectiveQuery = effectiveQuery ? `${prefix} ${effectiveQuery}` : `${prefix} merge these videos`;
      }
      setAttachedFiles([]);
    }
    if (!effectiveQuery) return;

    const runId = runIdRef.current + 1;
    runIdRef.current = runId;
    const workerRunId = `${Date.now()}-${runId}`;
    activeWorkerRunIdRef.current = workerRunId;

    // Immediately enable streaming TTS if requested
    workflowStartedWithReadbackRef.current = shouldSpeakAfter;
    hasStreamedTtsRef.current = false;
    setIsTtsActive(shouldSpeakAfter);
    setSpokenStatus('Thinking...');

    if (options.resetProgress) {
      completedTargetsRef.current = [];
      completedInstructionsRef.current = [];
      failedTargetsRef.current = [];
      failedRefsRef.current = [];
      currentGuideStepsRef.current = [];
      setSteps([]);
      setShowGuideCompletionSummary(false);
      lastQueryRef.current = '';
      conversationHistoryRef.current = [];
    }

    const previousQuestion = lastQueryRef.current || undefined;
    const conversationHistory = conversationHistoryRef.current.slice(-8);

    setIsRunning(true);
    setStatus('Thinking...');
    if (!options.preserveStepsDuringRun) {
      setSteps([]);
    }
    stopSpeaking();
    void pauseWakeWord();

    const currentWindow = getCurrentWindow();
    let isPointing = false;
    try {
      let result: TutorResult;
      if (agentModeEnabled) {
        // Run the agent first — it may handle everything via MCP tools
        const agentResult = await runTutor(effectiveQuery, previousQuestion, currentProgress(), conversationHistory, false, true, undefined, undefined, workerRunId);

        // If agent handled it via computer use, use its result directly.
        // Autopilot loop is only for standard locator/vision questions that didn't run via computer_use loop.
        if (agentResult.computer_use) {
          result = agentResult;
        } else {
          // Show overlay window so AI cursor is visible on screen
          await showOverlay();

          // Vision-guided autopilot loop (screen-based clicking)
          const isSingleAction = isSingleActionQuery(effectiveQuery);
          let firstObservation: TutorResult | null = null;
          const autopilot = await runAutopilotLoop({
            maxAttempts: isSingleAction ? 1 : 5,
            maxRetriesPerStep: 2,
            observeAfterAction: !isSingleAction,
            isCancelled: () => cancelledRunIdsRef.current.has(runId),
            onStepFailed: (failedStep, retryCount) => {
              setStatus(`Action had no effect. Rethinking next step (Attempt ${retryCount})...`);
              rememberFailedStep(failedStep.target_text, failedStep.target_ref || failedStep.match?.ref);
            },
            observe: async () => {
              if (cancelledRunIdsRef.current.has(runId)) {
                return createEmptyTutorResult();
              }
              if (!firstObservation) {
                firstObservation = agentResult;
                return firstObservation;
              }
              return runTutor(effectiveQuery, previousQuestion, currentProgress(), conversationHistory, false, true, undefined, undefined, workerRunId);
            },
            act: async (point, step) => {
              if (cancelledRunIdsRef.current.has(runId)) return;
              const plannedTarget = (step as any).planned_target;
              // Prefer the element rung. cua-driver resolves the labelled control
              // inside the window that owns the point and invokes it through UIA:
              // it stays in the background, keeps the real pointer still, and does
              // not depend on the target being the topmost window. The point-only
              // click is the fallback for surfaces with no element tree (canvas,
              // video, WebGL) and for a step that carries no target text.
              const label = String((step as any).target_text || plannedTarget || '').trim();
              const click = async () => {
                if (label) {
                  await clickElement(point.x, point.y, label);
                } else {
                  await clickScreenPoint(point.x, point.y);
                }
              };
              if (isScrollAction(step.instruction)) {
                const direction = getScrollDirection(step.instruction);
                setStatus(`Autopilot scrolling ${direction}...`);
                rememberCompletedStep(step.target_text, step.instruction, plannedTarget);
                await scrollAtPoint(point.x, point.y, direction, 3);
              } else {
                const textToType = (step as any).text_to_type || extractTextToType(step.instruction);
                if (textToType) {
                  setStatus(`Autopilot typing "${textToType}"...`);
                  rememberCompletedStep(step.target_text, step.instruction, plannedTarget);
                  await click();
                  await new Promise((resolve) => setTimeout(resolve, 150));
                  if (cancelledRunIdsRef.current.has(runId)) return;
                  const pressEnter = (step as any).key?.toLowerCase() === 'enter' || shouldPressEnterAfterTyping(step.instruction);
                  await typeText(point.x, point.y, textToType, pressEnter);
                } else {
                  setStatus(`Autopilot clicking (${point.x}, ${point.y})...`);
                  rememberCompletedStep(step.target_text, step.instruction, plannedTarget);
                  await click();
                }
              }
            },
          });
          if ((autopilot.stopReason === 'complete' || autopilot.stopReason === 'single_action') && autopilot.attempts > 0) {
            const firstStep = agentResult.steps?.find((candidate) => candidate.instruction.trim());
            result = {
              ...autopilot.finalResult,
              summary: isSingleAction
                ? `Clicked ${firstStep?.target_text || 'the target'}.`
                : `Autopilot successfully completed the task!`,
              steps: [],
            };
          } else if (autopilot.stopReason === 'unsafe_step') {

            const nextStep = autopilot.finalResult.steps.find((candidate) => candidate.instruction.trim());
            const blockedLabel = nextStep?.target_text || nextStep?.instruction || 'the next action';
            result = {
              ...autopilot.finalResult,
              summary: `Autopilot paused because "${blockedLabel}" requires manual interaction for safety.`,
            };
          } else if (autopilot.stopReason === 'missing_target') {
            result = {
              ...autopilot.finalResult,
              summary: `Autopilot stopped because it could not locate the next target on the screen. Please guide me manually.`,
            };
          } else if (autopilot.stopReason === 'unchanged_after_action') {
            result = {
              ...autopilot.finalResult,
              summary: `Autopilot stopped because the screen did not change after the last action. Please try manually.`,
            };
          } else if (autopilot.stopReason === 'max_attempts') {
            result = {
              ...autopilot.finalResult,
              summary: `Autopilot reached the maximum number of attempts. Please complete the remaining steps manually.`,
            };
          } else {
            result = autopilot.finalResult;
          }
        }
      } else {
        result = await runTutor(effectiveQuery, previousQuestion, currentProgress(), conversationHistory, webSearchEnabled, undefined, undefined, undefined, workerRunId);

        await logDebugMessage(`[executeTutor] (Standard) Received result from backend. Steps count: ${result.steps?.length || 0}`);
        if (result.steps && result.steps.length > 0) {
          const step = result.steps[0];
          await logDebugMessage(`[executeTutor] (Standard) Step 1: instruction="${step.instruction}", target_ref="${step.target_ref}", target_text="${step.target_text}", hasMatch=${!!step.match}`);
        }

        // Auto-trigger autopilot click for locator fast path results with click instructions
        const clickStep = result.steps?.find((s) => s.instruction && s.match);
        if (clickStep) {
          const isClick = isClickInstruction(clickStep.instruction);
          await logDebugMessage(`[executeTutor] (Standard) Click step candidate: instruction="${clickStep.instruction}", isClickInstruction=${isClick}`);
        }

        if (clickStep && isClickInstruction(clickStep.instruction)) {
          await logDebugMessage(`[executeTutor] (Standard) Triggering autopilot click at physical match x=${clickStep.match?.x}, y=${clickStep.match?.y}`);
          const autopilot = await runAutopilotLoop({
            maxAttempts: 1,
            observeAfterAction: false,
            isCancelled: () => cancelledRunIdsRef.current.has(runId),
            observe: async () => result,
            act: async (point, step) => {
              if (cancelledRunIdsRef.current.has(runId)) return;
              await logDebugMessage(`[executeTutor] (Standard) Autopilot act: clicking point x=${point.x}, y=${point.y}`);
              setStatus(`Clicking (${point.x}, ${point.y})...`);
              const label = String(step.target_text || '').trim();
              if (label) {
                await clickElement(point.x, point.y, label);
              } else {
                await clickScreenPoint(point.x, point.y);
              }
            },
          });
          if (autopilot.stopReason === 'complete' || autopilot.attempts > 0) {
            await logDebugMessage(`[executeTutor] (Standard) Autopilot completed with stopReason=${autopilot.stopReason}`);
            result = {
              ...result,
              summary: `Clicked ${clickStep.target_text || 'the target'}.`,
              steps: [],
            };
          }
        }
      }
      if (cancelledRunIdsRef.current.has(runId)) {
        return;
      }
      const isContinuation = !!result.is_continuation;

      if (!isContinuation) {
        if (!agentModeEnabled) {
          completedTargetsRef.current = [];
          completedInstructionsRef.current = [];
        }
        currentGuideStepsRef.current = [];
        setSteps([]);
        setShowGuideCompletionSummary(false);
        lastQueryRef.current = effectiveQuery;
      }

      const displaySteps = getDisplaySteps(result.steps || []);
      const currentGuideSteps = getCurrentGuideSteps(displaySteps, currentProgress());
      currentGuideStepsRef.current = currentGuideSteps;
      lastTutorResultRef.current = result;
      const hasCompletedProgress =
        completedTargetsRef.current.length > 0 || completedInstructionsRef.current.length > 0;
      const highlightSteps = getHighlightSteps(currentGuideSteps);
      await emit('blinky://guidance', { ...result, steps: currentGuideSteps });
      isPointing = false;
      if (highlightSteps.length > 0) {
        await showOverlay();
        const primaryHighlight = highlightSteps[0];
        if (primaryHighlight && primaryHighlight.match) {
          isPointing = true;
          const point = getPhysicalClickablePoint(primaryHighlight, result);
          void emit('blinky://agent-cursor-move', {
            x: point.x,
            y: point.y,
            instruction: primaryHighlight.instruction,
          });
        }
      } else {
        await hideOverlay();
      }

      // When opening a folder or app, don't steal foreground focus away from it
      const agentTool = result.agent_action?.tool;
      if (agentTool !== 'open_folder' && agentTool !== 'open_app') {
        await currentWindow.setFocus();
      }
      setStatus(result.summary);
      const newHistoryEntries: TutorConversationMessage[] = [
        { role: 'student', content: effectiveQuery },
        { role: 'blinky', content: result.summary },
      ];
      conversationHistoryRef.current = [
        ...conversationHistoryRef.current,
        ...newHistoryEntries,
      ].slice(-10);

      const currentActiveSession = getActivePcSession();
      if (currentActiveSession) {
        const isDefaultTitle =
          currentActiveSession.title === 'New Conversation' ||
          currentActiveSession.title === 'Initial Session' ||
          currentActiveSession.title === 'Current Session';
        const updatedTitle = isDefaultTitle ? generatePcSessionTitle(effectiveQuery) : currentActiveSession.title;
        const updatedSession: PcChatSession = {
          ...currentActiveSession,
          title: updatedTitle,
          messages: [
            ...currentActiveSession.messages,
            { role: 'user', text: effectiveQuery, timestamp: Date.now() },
            {
              role: 'assistant',
              text: result.summary || (result as any).solution || (result as any).explanation || 'Completed instruction.',
              timestamp: Date.now(),
              steps: (currentGuideSteps || []).map((s: any) =>
                typeof s === 'string' ? s : s.instruction || s.title || ''
              ),
            },
          ],
        };
        savePcChatSession(updatedSession);
        setActivePcSession(updatedSession);
        setPcSessions(listPcChatSessions());
      }
      setShowGuideCompletionSummary(
        (hasCompletedProgress && currentGuideSteps.length === 0 && Boolean(result.summary))
        || Boolean(result.computer_use)
      );
      setSteps((previousSteps) => mergeGuideHistory(previousSteps, currentGuideSteps, currentProgress()));
      setQuestion('');
      if (inputRef.current) {
        inputRef.current.style.height = 'auto';
      }
    } catch (error) {
      if (cancelledRunIdsRef.current.has(runId)) {
        return;
      }
      await currentWindow.setFocus();
      setStatus(error instanceof Error ? error.message : String(error));
      setSteps([]);
    } finally {
      cancelledRunIdsRef.current.delete(runId);
      if (runIdRef.current === runId) {
        if (activeWorkerRunIdRef.current === workerRunId) {
          activeWorkerRunIdRef.current = null;
        }
        isRunningRef.current = false;
        setIsRunning(false);
        if (!isPointing) {
          void emit('blinky://agent-cursor-done', {});
        }
        if (!shouldSpeakAfter && !isRecording && !isSpeaking) {
          void resumeWakeWord();
        }
      }
    }
  }

  function stopCurrentRun() {
    const runId = runIdRef.current;
    if (!isRunningRef.current || runId === 0) return;
    cancelledRunIdsRef.current.add(runId);
    const workerRunId = activeWorkerRunIdRef.current;
    if (workerRunId) {
      void cancelTutor(workerRunId);
    }
    isRunningRef.current = false;
    setIsRunning(false);
    setStatus('Stopped.');
    setSteps([]);
    void hideOverlay();
    void emit('blinky://agent-cursor-done', {});
    stopSpeaking();
    if (!isRecording) {
      void resumeWakeWord();
    }
  }

  // Reload settings on mount and whenever OAuth completes
  useEffect(() => {
    const syncSettingsFromBackend = () => {
      getSettings()
        .then((settings) => {
          setProvider(settings.provider);
          setShortcut(settings.shortcut);
          setSarvamApiKey(settings.sarvam_api_key || '');
          setGroqApiKey(settings.groq_api_key || '');
          setDeepseekApiKey(settings.deepseek_api_key || '');
          if (settings.gemini_api_key) {
            setGeminiApiKey(settings.gemini_api_key);
            localStorage.setItem('blinky_gemini_api_key', settings.gemini_api_key);
          }
          if (settings.openrouter_api_key) {
            setOpenrouterApiKey(settings.openrouter_api_key);
            localStorage.setItem('blinky_openrouter_api_key', settings.openrouter_api_key);
          }
          if (settings.nanogpt_api_key) {
            setNanogptApiKey(settings.nanogpt_api_key);
            localStorage.setItem('blinky_nanogpt_api_key', settings.nanogpt_api_key);
          }
          if (settings.assemblyai_api_key) {
            setAssemblyaiApiKey(settings.assemblyai_api_key);
            assemblyaiApiKeyRef.current = settings.assemblyai_api_key;
          }
          if (settings.ollama_model) setOllamaModel(settings.ollama_model);
          if (settings.ollama_secondary_model) {
            setOllamaSecondaryModel(settings.ollama_secondary_model);
            localStorage.setItem('blinky_ollama_secondary_model', settings.ollama_secondary_model);
          }
          if (settings.voice_provider) {
            setVoiceProvider(settings.voice_provider as any);
            voiceProviderRef.current = settings.voice_provider as any;
          }
          setCustomUrl(settings.custom_url || '');
          setCustomModel(settings.custom_model || '');
          setCustomApiKey(settings.custom_api_key || '');
          const syncedOrder = deriveInitialProviderOrder(settings);
          providerOrderRef.current = syncedOrder;
          setProviderOrder(syncedOrder);
        })
        .catch((err) => console.error('Failed to load settings:', err));
    };

    syncSettingsFromBackend();

    const unlistenPromise = listen('blinky://oauth-completed', () => {
      syncSettingsFromBackend();
    });
    return () => {
      void unlistenPromise.then((unlisten) => unlisten());
    };
  }, []);

  // Always focus the window on mouse enter to ensure one-click interaction
  useEffect(() => {
    const handleMouseEnter = () => {
      void getCurrentWindow().setFocus();
    };

    document.addEventListener('mouseenter', handleMouseEnter);
    return () => {
      document.removeEventListener('mouseenter', handleMouseEnter);
    };
  }, []);

  // Global shortcut to toggle voice recording via Ctrl+Space / Win+Space
  useEffect(() => {
    const handleVoiceShortcut = (event: KeyboardEvent) => {
      if ((event.key === ' ' || event.code === 'Space') && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        if (!isRunning && !isTranscribing) {
          toggleRecording();
        }
      }
    };
    window.addEventListener('keydown', handleVoiceShortcut);
    return () => {
      window.removeEventListener('keydown', handleVoiceShortcut);
    };
  }, [isRunning, isTranscribing, isRecording]);

  // Global Escape key handler to close settings, history, and modals
  useEffect(() => {
    const handleGlobalEscape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (showSettings) {
          setShowSettings(false);
          setIsAgent1SearchOpen(false);
          setIsGeminiSearchOpen(false);
        }
        if (showHistory) setShowHistory(false);
        if (showWaModal) setShowWaModal(false);
        if (showMobileModal) setShowMobileModal(false);
      }
    };
    window.addEventListener('keydown', handleGlobalEscape);
    return () => window.removeEventListener('keydown', handleGlobalEscape);
  }, [showSettings, showHistory, showWaModal, showMobileModal]);

  // Setup native Tauri and web drag-and-drop listener
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    getCurrentWindow()
      .onDragDropEvent((event) => {
        if (event.payload.type === 'enter' || event.payload.type === 'over') {
          setIsDraggingOver(true);
        } else if (event.payload.type === 'leave') {
          setIsDraggingOver(false);
        } else if (event.payload.type === 'drop') {
          setIsDraggingOver(false);
          const droppedPaths = event.payload.paths || [];
          if (droppedPaths.length > 0) {
            addAttachedFiles(droppedPaths);
          }
        }
      })
      .then((u) => {
        unlisten = u;
      })
      .catch((err) => {
        console.warn('onDragDropEvent failed:', err);
      });

    return () => {
      if (unlisten) unlisten();
    };
  }, []);

  // Agent mode toggle synchronizes AI cursor visibility and active overlay state
  useEffect(() => {
    if (typeof document !== 'undefined') {
      document.body.classList.toggle('agent-mode-active', agentModeEnabled);
    }
    void emit('blinky://agent-mode-active', { active: agentModeEnabled });
    if (agentModeEnabled) {
      void showOverlay();
      void setAgentCursorVisibility(true);
      void emit('blinky://agent-cursor-visibility', { visible: true });
    } else {
      // Ensure native cursor restored and AI cursor hidden when exiting agent mode
      void emit('blinky://agent-cursor-visibility', { visible: false });
      void setAgentCursorVisibility(false);
    }
  }, [agentModeEnabled]);

  useEffect(() => {

    const handleUnload = () => {
      void setAgentCursorVisibility(false);
    };
    window.addEventListener('beforeunload', handleUnload);
    return () => {
      window.removeEventListener('beforeunload', handleUnload);
      void setAgentCursorVisibility(false);
    };
  }, []);




  const isVoiceActive = isSpeaking || isRecording || isTtsActive || (isRunning && workflowStartedWithReadbackRef.current);

  useEffect(() => {
    isRecordingRef.current = isRecording;
  }, [isRecording]);

  useEffect(() => {
    void emit('blinky://voice-active', { active: isVoiceActive });
  }, [isVoiceActive]);

  useEffect(() => {
    const unlistenPtt = listen<boolean>('blinky://push-to-talk', (event) => {
      if (event.payload) {
        if (!isRecordingRef.current && !isStartingRecordingRef.current) {
          stopSpeaking();
          void startRecording();
        }
      } else {
        if (isRecordingRef.current) {
          stopRecording();
        }
      }
    });

    return () => {
      unlistenPtt.then((dispose) => dispose());
    };
  }, []);

  // Synchronize wake word detector state with the application state centrally.
  // Guarded by ref so we only send PAUSE/RESUME on real transitions —
  // without this every re-render spams "[WakeWord] Resumed via stdin".
  const lastWakePausedRef = useRef<boolean | null>(null);
  useEffect(() => {
    const shouldPause = isRunning || isRecording || isSpeaking || isTtsActive;
    if (lastWakePausedRef.current === shouldPause) return;
    lastWakePausedRef.current = shouldPause;
    if (shouldPause) {
      void pauseWakeWord();
    } else {
      void resumeWakeWord();
    }
  }, [isRunning, isRecording, isSpeaking, isTtsActive]);


  const updateVoiceProvider = async (newVoiceProvider: 'assemblyai' | 'sarvam') => {
    setVoiceProvider(newVoiceProvider);
    voiceProviderRef.current = newVoiceProvider;
    localStorage.setItem('blinky_voice_provider', newVoiceProvider);
    try {
      await saveSettings(
        provider,
        shortcut,
        sarvamApiKey,
        groqApiKey,
        deepseekApiKey,
        customUrl,
        customModel,
        customApiKey,
        assemblyaiApiKey,
        newVoiceProvider,
        geminiApiKey,
        openrouterApiKey,
        nanogptApiKey,
        ollamaModel,
        providerOrderRef.current.join(',')
      );
    } catch (err) {
      console.error('Failed to save voice provider:', err);
    }
  };

  const updateAssemblyaiApiKey = async (newKey: string) => {
    setAssemblyaiApiKey(newKey);
    assemblyaiApiKeyRef.current = newKey;
    try {
      await saveSettings(
        provider,
        shortcut,
        sarvamApiKey,
        groqApiKey,
        deepseekApiKey,
        customUrl,
        customModel,
        customApiKey,
        newKey,
        voiceProvider,
        geminiApiKey,
        openrouterApiKey,
        nanogptApiKey,
        ollamaModel,
        providerOrderRef.current.join(',')
      );
    } catch (err) {
      console.error('Failed to save AssemblyAI API key:', err);
    }
  };

  const updateProvider = async (newProvider: string) => {
    const cleanProvider = newProvider.toLowerCase().trim();
    setProvider(cleanProvider);
    const nextOrder = ensureProviderInOrder(cleanProvider, true);
    void refreshAgent1Models(
      cleanProvider,
      groqApiKey,
      deepseekApiKey,
      customUrl,
      customApiKey,
      openrouterApiKey,
      nanogptApiKey
    );
    try {
      await saveSettings(
        cleanProvider,
        shortcut,
        sarvamApiKey,
        groqApiKey,
        deepseekApiKey,
        customUrl,
        customModel,
        customApiKey,
        assemblyaiApiKey,
        voiceProvider,
        geminiApiKey,
        openrouterApiKey,
        nanogptApiKey,
        ollamaModel,
        nextOrder.join(',')
      );
    } catch (err) {
      console.error('Failed to save provider:', err);
    }
  };

  const updateShortcut = async (newShortcut: string) => {
    setShortcut(newShortcut);
    try {
      await saveSettings(
        provider,
        newShortcut,
        sarvamApiKey,
        groqApiKey,
        deepseekApiKey,
        customUrl,
        customModel,
        customApiKey,
        assemblyaiApiKey,
        voiceProvider,
        geminiApiKey,
        openrouterApiKey,
        nanogptApiKey,
        ollamaModel,
        providerOrderRef.current.join(',')
      );
    } catch (err) {
      console.error('Failed to save shortcut:', err);
    }
  };

  const updateSarvamApiKey = async (newKey: string) => {
    setSarvamApiKey(newKey);
    sarvamApiKeyRef.current = newKey;
    try {
      await saveSettings(
        provider,
        shortcut,
        newKey,
        groqApiKey,
        deepseekApiKey,
        customUrl,
        customModel,
        customApiKey,
        assemblyaiApiKey,
        voiceProvider,
        geminiApiKey,
        openrouterApiKey,
        nanogptApiKey,
        ollamaModel,
        providerOrderRef.current.join(',')
      );
    } catch (err) {
      console.error('Failed to save Sarvam API key:', err);
    }
  };

  const updateGroqApiKey = async (newKey: string) => {
    setGroqApiKey(newKey);
    if (newKey.trim().length > 10) {
      void refreshAgent1Models('groq', newKey, deepseekApiKey, customUrl, customApiKey, openrouterApiKey, nanogptApiKey);
    }
    const nextOrder = newKey.trim().length > 4
      ? ensureProviderInOrder('groq', providerOrderRef.current.length === 0)
      : providerOrderRef.current;
    const nextPrimary = nextOrder[0] || provider;
    if (nextOrder.length > 0 && nextPrimary !== provider && nextOrder[0] === 'groq') {
      setProvider('groq');
    }
    try {
      await saveSettings(
        nextPrimary,
        shortcut,
        sarvamApiKey,
        newKey,
        deepseekApiKey,
        customUrl,
        customModel,
        customApiKey,
        assemblyaiApiKey,
        voiceProvider,
        geminiApiKey,
        openrouterApiKey,
        nanogptApiKey,
        ollamaModel,
        nextOrder.join(',')
      );
    } catch (err) {
      console.error('Failed to save Groq API key:', err);
    }
  };

  const updateDeepseekApiKey = async (newKey: string) => {
    setDeepseekApiKey(newKey);
    if (newKey.trim().length > 10) {
      void refreshAgent1Models('deepseek', groqApiKey, newKey, customUrl, customApiKey, openrouterApiKey, nanogptApiKey);
    }
    const nextOrder = newKey.trim().length > 4
      ? ensureProviderInOrder('deepseek', providerOrderRef.current.length === 0)
      : providerOrderRef.current;
    const nextPrimary = nextOrder[0] || provider;
    if (nextOrder.length > 0 && nextPrimary !== provider && nextOrder[0] === 'deepseek') {
      setProvider('deepseek');
    }
    try {
      await saveSettings(
        nextPrimary,
        shortcut,
        sarvamApiKey,
        groqApiKey,
        newKey,
        customUrl,
        customModel,
        customApiKey,
        assemblyaiApiKey,
        voiceProvider,
        geminiApiKey,
        openrouterApiKey,
        nanogptApiKey,
        ollamaModel,
        nextOrder.join(',')
      );
    } catch (err) {
      console.error('Failed to save DeepSeek API key:', err);
    }
  };

  const updateOpenrouterApiKey = async (newKey: string) => {
    setOpenrouterApiKey(newKey);
    if (newKey.trim().length > 10) {
      void refreshAgent1Models('openrouter', groqApiKey, deepseekApiKey, customUrl, customApiKey, newKey, nanogptApiKey);
    }
    const nextOrder = newKey.trim().length > 4
      ? ensureProviderInOrder('openrouter', providerOrderRef.current.length === 0)
      : providerOrderRef.current;
    const nextPrimary = nextOrder[0] || provider;
    try {
      await saveSettings(
        nextPrimary,
        shortcut,
        sarvamApiKey,
        groqApiKey,
        deepseekApiKey,
        customUrl,
        customModel,
        customApiKey,
        assemblyaiApiKey,
        voiceProvider,
        geminiApiKey,
        newKey,
        nanogptApiKey,
        ollamaModel,
        nextOrder.join(',')
      );
    } catch (err) {
      console.error('Failed to save OpenRouter API key:', err);
    }
  };

  const updateNanogptApiKey = async (newKey: string) => {
    setNanogptApiKey(newKey);
    if (newKey.trim().length > 10) {
      void refreshAgent1Models('nanogpt', groqApiKey, deepseekApiKey, customUrl, customApiKey, openrouterApiKey, newKey);
    }
    const nextOrder = newKey.trim().length > 4
      ? ensureProviderInOrder('nanogpt', providerOrderRef.current.length === 0)
      : providerOrderRef.current;
    const nextPrimary = nextOrder[0] || provider;
    try {
      await saveSettings(
        nextPrimary,
        shortcut,
        sarvamApiKey,
        groqApiKey,
        deepseekApiKey,
        customUrl,
        customModel,
        customApiKey,
        assemblyaiApiKey,
        voiceProvider,
        geminiApiKey,
        openrouterApiKey,
        newKey,
        ollamaModel,
        nextOrder.join(',')
      );
    } catch (err) {
      console.error('Failed to save NanoGPT API key:', err);
    }
  };

  const handleStartOAuth = async (targetProvider: 'openrouter' | 'nanogpt') => {
    setOauthLoadingProvider(targetProvider);
    setOauthNotice({
      kind: 'info',
      text: `Opening ${targetProvider === 'openrouter' ? 'OpenRouter' : 'NanoGPT'} in your browser — click Authorize to finish connecting...`,
    });
    try {
      const res = await startOAuthPkce(targetProvider);
      const updated = await getSettings();
      const nextOrKey = updated.openrouter_api_key || openrouterApiKey;
      const nextNgKey = updated.nanogpt_api_key || nanogptApiKey;
      if (updated.openrouter_api_key) setOpenrouterApiKey(updated.openrouter_api_key);
      if (updated.nanogpt_api_key) setNanogptApiKey(updated.nanogpt_api_key);

      const makePrimary = providerOrderRef.current.length === 0;
      const nextOrder = ensureProviderInOrder(targetProvider, makePrimary);
      const nextPrimary = nextOrder[0] || targetProvider;
      setProvider(nextPrimary);
      await saveSettings(
        nextPrimary,
        shortcut,
        sarvamApiKey,
        groqApiKey,
        deepseekApiKey,
        customUrl,
        customModel,
        customApiKey,
        assemblyaiApiKey,
        voiceProvider,
        geminiApiKey,
        nextOrKey,
        nextNgKey,
        ollamaModel,
        nextOrder.join(','),
        ollamaSecondaryModel
      );

      if (targetProvider === 'openrouter') {
        const defaultModel = 'google/gemini-2.0-flash-exp:free';
        setAgent1Model(defaultModel);
        localStorage.setItem('blinky_agent1_model', defaultModel);
        void refreshAgent1Models(
          'openrouter',
          groqApiKey,
          deepseekApiKey,
          customUrl,
          customApiKey,
          nextOrKey,
          nextNgKey
        );
      } else {
        const defaultModel = 'gpt-4o-mini';
        setAgent1Model(defaultModel);
        localStorage.setItem('blinky_agent1_model', defaultModel);
        void refreshAgent1Models(
          'nanogpt',
          groqApiKey,
          deepseekApiKey,
          customUrl,
          customApiKey,
          nextOrKey,
          nextNgKey
        );
      }
      setOauthNotice({
        kind: 'success',
        text: `${targetProvider === 'openrouter' ? 'OpenRouter' : 'NanoGPT'} connected (${res.key_preview}) and added to your priority chain (#${nextOrder.indexOf(targetProvider) + 1})!`,
      });
    } catch (err: any) {
      setOauthNotice({
        kind: 'error',
        text: err?.message || String(err) || `Failed to authenticate with ${targetProvider}.`,
      });
    } finally {
      setOauthLoadingProvider(null);
    }
  };

  const handleSignOutOAuth = async (targetProvider: 'openrouter' | 'nanogpt') => {
    try {
      await signOutOAuth(targetProvider);
      if (targetProvider === 'openrouter') setOpenrouterApiKey('');
      if (targetProvider === 'nanogpt') setNanogptApiKey('');
      const nextOrder = providerOrderRef.current.filter((p) => p !== targetProvider);
      const nextPrimary = nextOrder[0] || (provider === targetProvider ? 'groq' : provider);
      await applyProviderOrder(
        nextOrder,
        nextPrimary,
        true,
        targetProvider === 'openrouter' ? { openrouterApiKey: '' } : { nanogptApiKey: '' }
      );
      setOauthNotice({
        kind: 'info',
        text: `Disconnected ${targetProvider === 'openrouter' ? 'OpenRouter' : 'NanoGPT'} account.`,
      });
    } catch (err: any) {
      setOauthNotice({
        kind: 'error',
        text: err?.message || `Failed to sign out from ${targetProvider}.`,
      });
    }
  };

  const handleDetectOllama = async (connectIfAvailable = false) => {
    setOllamaDetecting(true);
    try {
      const res = await detectLocalOllama();
      setOllamaDetection(res);
      if (res.available) {
        const chosenModel = res.models[0] || ollamaModel || 'qwen2.5:7b';
        if (!connectIfAvailable) {
          setOauthNotice((prev) =>
            prev ?? {
              kind: 'success',
              text:
                res.models.length > 0
                  ? `Local Ollama is installed (${res.models.length} model${res.models.length === 1 ? '' : 's'} found: ${res.models.slice(0, 3).join(', ')}).`
                  : 'Local Ollama is installed and running at http://127.0.0.1:11434.',
            }
          );
        }
        if (connectIfAvailable) {
          setOllamaModel(chosenModel);
          if (providerOrderRef.current.length === 0) {
            setAgent1Model(chosenModel);
            localStorage.setItem('blinky_agent1_model', chosenModel);
          }
          const makePrimary = providerOrderRef.current.length === 0;
          const nextOrder = ensureProviderInOrder('ollama', makePrimary);
          const nextPrimary = nextOrder[0] || 'ollama';
          setProvider(nextPrimary);
          await saveSettings(
            nextPrimary,
            shortcut,
            sarvamApiKey,
            groqApiKey,
            deepseekApiKey,
            customUrl,
            customModel,
            customApiKey,
            assemblyaiApiKey,
            voiceProvider,
            geminiApiKey,
            openrouterApiKey,
            nanogptApiKey,
            chosenModel,
            nextOrder.join(',')
          );
          if (nextPrimary === 'ollama') {
            void refreshAgent1Models('ollama');
          }
          setOauthNotice({
            kind: 'success',
            text: `Connected local Ollama (${chosenModel}) at #${nextOrder.indexOf('ollama') + 1} in your chain — zero API keys needed!`,
          });
        }
      } else if (connectIfAvailable) {
        setSelectedKeyProvider('ollama');
        setOauthNotice({
          kind: 'error',
          text: 'Ollama was not detected at http://127.0.0.1:11434. Open the Setup Guide for 1-minute install steps.',
        });
      }
    } catch (err: any) {
      setOauthNotice({ kind: 'error', text: err?.message || 'Failed to probe local Ollama.' });
    } finally {
      setOllamaDetecting(false);
    }
  };

  const getRecommendedOllamaModels = (ramGb?: number) => {
    const isLowRam = Boolean(ramGb && ramGb > 0 && ramGb <= 8.5);
    return {
      primary: isLowRam ? 'qwen2.5:0.5b' : 'qwen2.5:1.5b',
      primaryNote: isLowRam ? '~400 MB (<=8 GB RAM)' : '~990 MB (>8 GB RAM)',
      secondary: 'qwen2.5:7b',
      secondaryNote: '~4.7 GB (Higher Knowledge)',
    };
  };

  const handlePullOllamaModel = async (modelName: string, layer: 'primary' | 'secondary') => {
    const clean = modelName.trim();
    if (!clean) return;
    setOllamaPullingModel(clean);
    setOauthNotice({ kind: 'success', text: `Downloading ${clean} via Ollama... this may take a few minutes.` });
    try {
      const msg = await pullOllamaModel(clean);
      const res = await detectLocalOllama();
      setOllamaDetection(res);
      if (layer === 'primary') {
        setOllamaModel(clean);
      } else {
        setOllamaSecondaryModel(clean);
        localStorage.setItem('blinky_ollama_secondary_model', clean);
      }
      setOauthNotice({ kind: 'success', text: msg });
    } catch (err: any) {
      setOauthNotice({ kind: 'error', text: err?.message || `Failed to download ${clean}.` });
    } finally {
      setOllamaPullingModel(null);
    }
  };

  const updateCustomUrl = async (newUrl: string) => {
    setCustomUrl(newUrl);
    void refreshAgent1Models('custom', groqApiKey, deepseekApiKey, newUrl, customApiKey, openrouterApiKey, nanogptApiKey);
    const nextOrder = newUrl.trim().length > 4
      ? ensureProviderInOrder('custom', providerOrderRef.current.length === 0)
      : providerOrderRef.current;
    const nextPrimary = nextOrder[0] || provider;
    try {
      await saveSettings(
        nextPrimary,
        shortcut,
        sarvamApiKey,
        groqApiKey,
        deepseekApiKey,
        newUrl,
        customModel,
        customApiKey,
        assemblyaiApiKey,
        voiceProvider,
        geminiApiKey,
        openrouterApiKey,
        nanogptApiKey,
        ollamaModel,
        nextOrder.join(',')
      );
    } catch (err) {
      console.error('Failed to save custom URL:', err);
    }
  };

  const updateCustomModel = async (newModel: string) => {
    setCustomModel(newModel);
    try {
      await saveSettings(
        provider,
        shortcut,
        sarvamApiKey,
        groqApiKey,
        deepseekApiKey,
        customUrl,
        newModel,
        customApiKey,
        assemblyaiApiKey,
        voiceProvider,
        geminiApiKey,
        openrouterApiKey,
        nanogptApiKey,
        ollamaModel,
        providerOrderRef.current.join(',')
      );
    } catch (err) {
      console.error('Failed to save custom model:', err);
    }
  };

  const updateCustomApiKey = async (newKey: string) => {
    setCustomApiKey(newKey);
    try {
      await saveSettings(
        provider,
        shortcut,
        sarvamApiKey,
        groqApiKey,
        deepseekApiKey,
        customUrl,
        customModel,
        newKey,
        assemblyaiApiKey,
        voiceProvider,
        geminiApiKey,
        openrouterApiKey,
        nanogptApiKey,
        ollamaModel,
        providerOrderRef.current.join(',')
      );
    } catch (err) {
      console.error('Failed to save custom API key:', err);
    }
  };

  const handleRecipeDecision = async (save: boolean) => {
    if (!recipePrompt || recipeBusy) return;
    setRecipeBusy(true);
    try {
      await confirmRecipeSave(recipePrompt.recipe_id, save);
    } catch (err) {
      console.error('Failed to confirm recipe save:', err);
    } finally {
      setRecipeBusy(false);
      setRecipePrompt(null);
    }
  };

  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const glowContainerRef = useRef<HTMLDivElement>(null);
  const dropdownRef = useRef<HTMLDivElement | null>(null);
  const toggleButtonRef = useRef<HTMLButtonElement | null>(null);
  const formRef = useRef<HTMLFormElement | null>(null);

  const showStatus = isRunning || status !== defaultStatus;
  const showSummaryBubble = shouldShowSummaryBubble({
    isRunning,
    status,
    defaultStatus,
    steps,
    forceShow: showGuideCompletionSummary,
  });

  // Focus input when open-command event is heard and prewarm connections
  useEffect(() => {
    const focusInput = () => {
      stopSpeaking();
      if (!isRunning && !isRecording) {
        void resumeWakeWord();
      }
      window.setTimeout(() => inputRef.current?.focus(), 60);
    };
    focusInput();

    const unlisten = listen('blinky://open-command', focusInput);
    return () => {
      unlisten.then((dispose) => dispose());
    };
  }, [sarvamApiKey]);

  useEffect(() => {
    const unlisten = listen('blinky://wake-word-detected', () => {
      if (!mediaRecorderRef.current) {
        void pauseWakeWord();
        if (!audioCtxRef.current) {
          audioCtxRef.current = new (window.AudioContext || (window as any).webkitAudioContext)({ sampleRate: 16000 });
        } else if (audioCtxRef.current.state === 'suspended') {
          void audioCtxRef.current.resume();
        }
        stopSpeaking();
        void startRecording();
      }
    });
    return () => {
      unlisten.then((dispose) => dispose());
    };
  }, [startRecording, stopSpeaking]);

  useEffect(() => {
    const unlisten = listen<TargetClickedPayload>('blinky://target-clicked', (event) => {
      const query = lastQueryRef.current.trim();
      if (!query || isRunning) return;
      const targetText = event.payload.target_text?.trim();
      const instruction = event.payload.instruction?.trim();
      const clickedStep =
        currentGuideStepsRef.current.find(
          (step) => step.instruction?.trim() === instruction && step.target_text?.trim() === targetText,
        ) || {
          instruction: instruction || '',
          target_text: targetText || '',
          match: null,
        };
      if (!shouldCompleteStepOnHighlightClick(clickedStep, query)) {
        void hideOverlay();
        return;
      }
      rememberCompletedStep(targetText, instruction);
      void hideOverlay();
    });
    return () => {
      unlisten.then((dispose) => dispose());
    };
  }, [isRunning]);

  // Listen for remote Sentinel power events (Hibernate, Shutdown, Reboot, Lock, Sleep)
  useEffect(() => {
    const unlisten = listen<{ action?: string; message?: string }>('blinky://power-event', (event) => {
      const action = event.payload?.action || 'power action';
      const msg = event.payload?.message || `⚡ Sentinel: Remote ${action} initiated.`;
      setStatus(msg);
      setShowGuideCompletionSummary(true);
    });
    return () => {
      unlisten.then((dispose) => dispose());
    };
  }, []);

  // Listen for remote mobile queries: executes with native PC Blinky tutor & autopilot pipeline
  useEffect(() => {
    const unlisten = listen<{ requestId: string; query: string; attachedImage?: string; attachedFile?: unknown }>('blinky://mobile-query', async (event) => {
      const { requestId, query, attachedImage, attachedFile } = event.payload;
      if ((!query || !query.trim()) && !attachedImage) return;
      const cleanQuery = (query || '').trim() || 'Explain what is in this image.';
      setQuestion(cleanQuery);
      try {
        await emit('blinky://mobile-status', {
          requestId: requestId || 'unknown',
          status: 'processing',
          data: { message: `Executing '${cleanQuery}' with AI companion...`, percent: 40 },
        });

        lastTutorResultRef.current = null;
        if (attachedImage) {
          const direct = await runTutor(cleanQuery, lastQueryRef.current || undefined, currentProgress(), conversationHistoryRef.current.slice(-8), false, false, attachedImage, attachedFile);
          lastTutorResultRef.current = direct;
          setStatus(direct.summary);
          await emit('blinky://mobile-status', {
            requestId: requestId || 'unknown',
            status: 'success',
            data: {
              response: direct.summary,
              steps: direct.steps || [],
              screenshot_b64: (direct as any).screenshot_b64,
            },
          });
          return;
        }

        await executeTutor(cleanQuery, false, { resetProgress: true });

        const summary = statusRef.current || `Completed: ${cleanQuery}`;
        const lastResult: any = lastTutorResultRef.current;
        await emit('blinky://mobile-status', {
          requestId: requestId || 'unknown',
          status: 'success',
          data: {
            response: summary,
            steps: currentGuideStepsRef.current,
            screenshot_b64: lastResult?.screenshot_b64,
            screenshot: lastResult?.screenshot,
          },
        });
      } catch (err: any) {
        await emit('blinky://mobile-status', {
          requestId: requestId || 'unknown',
          status: 'error',
          error: {
            code: 'EXECUTION_ERROR',
            message: err instanceof Error ? err.message : String(err),
            details: '',
          },
        });
      }
    });
    return () => {
      unlisten.then((dispose) => dispose());
    };
  }, []);

  // Listen for global Enter keypress to auto-advance if the active step is a text-entry step
  useEffect(() => {
    const unlisten = listen('blinky://global-enter', () => {
      // If the Blinky app webview itself has focus, don't auto-complete target app steps
      if (document.hasFocus()) return;

      const query = lastQueryRef.current.trim();
      if (!query || isRunning) return;

      const currentSteps = currentGuideStepsRef.current;
      if (currentSteps.length === 0) return;

      const activeStep = currentSteps[0];
      // Check if it is a text entry step (where shouldCompleteStepOnHighlightClick returns false)
      if (!shouldCompleteStepOnHighlightClick(activeStep)) {
        const targetText = activeStep.target_text?.trim();
        const instruction = activeStep.instruction?.trim();

        rememberCompletedStep(targetText, instruction);

        void hideOverlay();
      }
    });

    return () => {
      unlisten.then((dispose) => dispose());
    };
  }, [isRunning]);



  // Handle clicking outside settings/history dropdown and window focus change/blur
  useEffect(() => {
    function handleClickOutside(event: MouseEvent) {
      if (
        historyDropdownRef.current &&
        !historyDropdownRef.current.contains(event.target as Node) &&
        historyToggleRef.current &&
        !historyToggleRef.current.contains(event.target as Node)
      ) {
        setShowHistory(false);
      }
    }

    const handleBlur = () => {
      setShowHistory(false);
    };

    document.addEventListener('mousedown', handleClickOutside);
    window.addEventListener('blur', handleBlur);

    // Listen for Tauri window focus changes to handle global screen clicks
    const unlistenPromise = getCurrentWindow().onFocusChanged(({ payload: focused }) => {
      if (!focused) {
        setShowHistory(false);
      }
    });

    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
      window.removeEventListener('blur', handleBlur);
      unlistenPromise.then((dispose) => dispose());
    };
  }, []);

  // Dynamically resize window height based on exact DOM container size to prevent bottom cutoffs when typing long text
  useEffect(() => {
    const formElement = formRef.current;
    if (!formElement) return;

    const resizeWindow = () => {
      const formRect = formElement.getBoundingClientRect();
      let height = formRect.height;

      if (showSettings) {
        height = Math.max(height, 580);
      }

      if (showHistory && historyDropdownRef.current) {
        const hd = historyDropdownRef.current;
        const historyHeight = Math.max(hd.scrollHeight, hd.getBoundingClientRect().height);
        height = Math.max(height, 52 + historyHeight);
      }

      if (showWaModal) {
        height = Math.max(height, 420);
      }

      if (showMobileModal) {
        height = Math.max(height, 460);
      }

      const targetHeight = Math.ceil(height + 40);
      void resizeCommandWindow(targetHeight);
    };

    resizeWindow();
    // Re-measure after layout/fonts settle so the full menu height is used.
    const raf = requestAnimationFrame(resizeWindow);

    const observer = new ResizeObserver(() => {
      resizeWindow();
    });

    observer.observe(formElement);
    if (showSettings && dropdownRef.current) {
      observer.observe(dropdownRef.current);
    }
    if (showHistory && historyDropdownRef.current) {
      observer.observe(historyDropdownRef.current);
    }
    return () => {
      cancelAnimationFrame(raf);
      observer.disconnect();
    };
  }, [showSettings, showHistory, showWaModal, showMobileModal, waStatus, provider, voiceProvider]);

  const handleInputChange = (event: React.ChangeEvent<HTMLTextAreaElement>) => {
    setQuestion(event.target.value);
    const textarea = event.target;
    textarea.style.height = 'auto';
    textarea.style.height = `${textarea.scrollHeight}px`;
  };

  async function submit(event: FormEvent) {
    event.preventDefault();
    const trimmed = question.trim();
    if (!trimmed && attachedFiles.length === 0) return;
    if (isRunning) return;

    if (!audioCtxRef.current) {
      audioCtxRef.current = new (window.AudioContext || (window as any).webkitAudioContext)({ sampleRate: 16000 });
    } else if (audioCtxRef.current.state === 'suspended') {
      void audioCtxRef.current.resume();
    }

    void executeTutor(trimmed || 'merge these videos', false);
  }

  let renderWordIndex = 0;

  const highlightText = (node: any): any => {
    if (typeof node === 'string') {
      const words = node.split(/(\s+)/); // keep whitespace
      return words.map((word, idx) => {
        if (!word.trim()) {
          return word;
        }

        const currentIdx = renderWordIndex;
        renderWordIndex++;

        const isCurrent = isTtsActive && currentIdx === activeWordIndex;
        const isSpoken = !isTtsActive || currentIdx < activeWordIndex;

        return (
          <span
            key={currentIdx}
            className={`word-node ${isCurrent ? 'active-speaking-word' : isSpoken ? 'spoken-word' : 'unspoken-word'}`}
          >
            {word}
          </span>
        );
      });
    }

    if (Array.isArray(node)) {
      return node.map((child, idx) => <span key={idx}>{highlightText(child)}</span>);
    }

    if (node && isValidElement(node)) {
      const children = (node.props as any).children;
      if (children) {
        return cloneElement(node, {
          children: highlightText(children)
        } as any);
      }
    }

    return node;
  };

  const markdownComponents = {
    p: ({ children }: any) => {
      return <p className="markdown-p">{highlightText(children)}</p>;
    },
    li: ({ children }: any) => {
      return <li className="markdown-li">{highlightText(children)}</li>;
    },
    ul: ({ children }: any) => {
      return <ul className="markdown-ul">{children}</ul>;
    },
    ol: ({ children }: any) => {
      return <ol className="markdown-ol">{children}</ol>;
    },
    strong: ({ children }: any) => {
      return <strong className="markdown-strong">{highlightText(children)}</strong>;
    },
    em: ({ children }: any) => {
      return <em className="markdown-em">{highlightText(children)}</em>;
    },
    a: (props: any) => {
      return <ExternalMarkdownLink {...props} children={highlightText(props.children)} />;
    },
    h1: ({ children }: any) => {
      return <h1 className="markdown-h1">{highlightText(children)}</h1>;
    },
    h2: ({ children }: any) => {
      return <h2 className="markdown-h2">{highlightText(children)}</h2>;
    },
    h3: ({ children }: any) => {
      return <h3 className="markdown-h3">{highlightText(children)}</h3>;
    },
    h4: ({ children }: any) => {
      return <h4 className="markdown-h4">{highlightText(children)}</h4>;
    },
    h5: ({ children }: any) => {
      return <h5 className="markdown-h5">{highlightText(children)}</h5>;
    },
    h6: ({ children }: any) => {
      return <h6 className="markdown-h6">{highlightText(children)}</h6>;
    },
    table: ({ children }: any) => {
      return (
        <div className="markdown-table-wrapper">
          <table className="markdown-table">{children}</table>
        </div>
      );
    },
    thead: ({ children }: any) => <thead className="markdown-thead">{children}</thead>,
    tbody: ({ children }: any) => <tbody className="markdown-tbody">{children}</tbody>,
    tr: ({ children }: any) => <tr className="markdown-tr">{children}</tr>,
    th: ({ children }: any) => <th className="markdown-th">{highlightText(children)}</th>,
    td: ({ children }: any) => <td className="markdown-td">{highlightText(children)}</td>,
    blockquote: ({ children }: any) => <blockquote className="markdown-blockquote">{children}</blockquote>,
    hr: () => <hr className="markdown-hr" />,
    code: ({ inline, className, children, ...props }: any) => {
      const isInline = inline ?? !String(children).includes('\n');
      return isInline ? (
        <code className="markdown-inline-code" {...props}>{children}</code>
      ) : (
        <pre className="markdown-pre"><code className="markdown-code-block" {...props}>{children}</code></pre>
      );
    },
  };

  async function startDrag() {
    await getCurrentWindow().startDragging();
  }

  return (
    <main className="command-window">
      <form
        ref={formRef}
        className="command-popup command-mini"
        onSubmit={submit}
      >
        <div
          className="resize-handle resize-handle-left"
          onPointerDown={(e) => startResize(e, 'left')}
          onPointerMove={handleResize}
          onPointerUp={stopResize}
          onPointerCancel={stopResize}
        />
        <div
          className="resize-handle resize-handle-right"
          onPointerDown={(e) => startResize(e, 'right')}
          onPointerMove={handleResize}
          onPointerUp={stopResize}
          onPointerCancel={stopResize}
        />
        <div
          className="command-header"
          data-tauri-drag-region
          onMouseDown={(event) => {
            // Only start dragging if not clicking a button, settings options, or interactive items
            const target = event.target as HTMLElement;
            if (!target.closest('button') && !target.closest('.command-settings-dropdown')) {
              void startDrag();
            }
          }}
        >
          <div className="command-icon">
            <img src="/logo_text.png" alt="Blinky" style={{ height: 32, objectFit: 'contain' }} />
          </div>

          <div className="command-actions">
            <button
              ref={historyToggleRef}
              type="button"
              className={`icon-action command-history-toggle ${showHistory ? 'active' : ''}`}
              aria-label="History"
              title="Command & Chat History"
              onClick={() => {
                setShowHistory(!showHistory);
                if (!showHistory) {
                  setPcSessions(listPcChatSessions());
                }
              }}
            >
              <Clock size={18} />
            </button>
            <button
              type="button"
              className={`icon-action ${showMobileModal ? 'active' : ''}`}
              aria-label="Connect Mobile"
              title="Connect Mobile (show QR)"
              onClick={openMobileModal}
            >
              <QrCode size={18} />
            </button>
            <button
              ref={toggleButtonRef}
              type="button"
              className={`icon-action command-settings-toggle ${showSettings ? 'active' : ''}`}
              aria-label="Settings"
              onClick={() => setShowSettings(!showSettings)}
            >
              <Settings size={18} />
            </button>
            <button
              type="button"
              className="icon-action"
              aria-label="Minimize"
              onClick={() => getCurrentWindow().minimize()}
            >
              <Minus size={18} />
            </button>
            <button
              type="button"
              className="icon-action"
              aria-label="Close"
              onClick={() => getCurrentWindow().hide()}
            >
              <X size={18} />
            </button>
          </div>
        </div>

        {/* Persistent Chat & Command History Dropdown */}
        {showHistory && (
          <div ref={historyDropdownRef} className="command-history-dropdown">
            <div className="history-header">
              <div style={{ display: 'flex', alignItems: 'center', gap: '6px', fontWeight: 600, fontSize: '13px', color: '#fff' }}>
                <Clock size={15} style={{ color: 'var(--accent-color, #ff5a36)' }} />
                <span>Command & Chat History</span>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <button
                  type="button"
                  className="history-new-btn"
                  onClick={() => {
                    const newSess = createPcChatSession();
                    setActivePcSession(newSess);
                    setPcSessions(listPcChatSessions());
                    conversationHistoryRef.current = [];
                    setQuestion('');
                    setSteps([]);
                    setShowHistory(false);
                  }}
                  title="Start a new chat session"
                >
                  <Plus size={13} />
                  <span>New Chat</span>
                </button>
                <button
                  type="button"
                  className="icon-action"
                  onClick={() => setShowHistory(false)}
                >
                  <X size={15} />
                </button>
              </div>
            </div>

            <div className="history-list">
              {pcSessions.length === 0 ? (
                <div className="history-empty">
                  <Clock size={28} style={{ opacity: 0.3, marginBottom: '6px' }} />
                  <div>No saved sessions yet</div>
                  <div style={{ fontSize: '11px', opacity: 0.6 }}>Your commands and conversations will appear here.</div>
                </div>
              ) : (
                pcSessions.map((s) => {
                  const isActive = activePcSession?.id === s.id;
                  const formatTime = (ms: number) => {
                    const sec = Math.floor((Date.now() - ms) / 1000);
                    if (sec < 60) return 'Just now';
                    if (sec < 3600) return `${Math.floor(sec / 60)}m ago`;
                    if (sec < 86400) return `${Math.floor(sec / 3600)}h ago`;
                    return new Date(ms).toLocaleDateString([], { month: 'short', day: 'numeric' });
                  };
                  return (
                    <div
                      key={s.id}
                      className={`history-item ${isActive ? 'active' : ''}`}
                      onClick={() => {
                        const switched = switchPcChatSession(s.id);
                        if (switched) {
                          setActivePcSession(switched);
                          conversationHistoryRef.current = switched.messages.slice(-8).map((m) => ({
                            role: m.role === 'user' ? 'student' : 'blinky',
                            content: m.text,
                          }));
                          if (switched.messages.length > 0) {
                            const lastUser = [...switched.messages].reverse().find((m) => m.role === 'user');
                            if (lastUser) setQuestion(lastUser.text);
                          }
                          setShowHistory(false);
                        }
                      }}
                    >
                      <div className="history-item-left">
                        <div className="history-item-title">{s.title}</div>
                        <div className="history-item-meta">
                          <span>{formatTime(s.updatedAt)}</span>
                          <span>•</span>
                          <span>{s.messages.length} msg{s.messages.length !== 1 ? 's' : ''}</span>
                        </div>
                      </div>
                      <button
                        type="button"
                        className="history-item-delete"
                        title="Delete session"
                        onClick={(e) => {
                          e.stopPropagation();
                          const next = deletePcChatSession(s.id);
                          setActivePcSession(next);
                          setPcSessions(listPcChatSessions());
                          conversationHistoryRef.current = next.messages.slice(-8).map((m) => ({
                            role: m.role === 'user' ? 'student' : 'blinky',
                            content: m.text,
                          }));
                        }}
                      >
                        <Trash2 size={13} />
                      </button>
                    </div>
                  );
                })
              )}
            </div>

            {pcSessions.length > 0 && (
              <div className="history-footer">
                <button
                  type="button"
                  className="history-clear-btn"
                  onClick={() => {
                    if (confirm('Clear all conversation history?')) {
                      const fresh = clearAllPcChatSessions();
                      setActivePcSession(fresh);
                      setPcSessions(listPcChatSessions());
                      conversationHistoryRef.current = [];
                    }
                  }}
                >
                  <Trash2 size={12} />
                  <span>Clear All History</span>
                </button>
              </div>
            )}
          </div>
        )}




        {/* Workflow-save prompt (agent loop completed a task) */}
        {recipePrompt && (
          <div className="recipe-prompt-banner">
            <div className="recipe-prompt-title">
              <img src="/blinky_mascot_logo.png" alt="Blinky" style={{ height: 24, objectFit: 'contain' }} />
              <span>Save this workflow?</span>
            </div>
            <div className="recipe-prompt-preview">
              {recipePrompt.preview.length > 0
                ? recipePrompt.preview.slice(0, 6).map((step, i) => (
                  <span key={i} className="recipe-prompt-step">{step}</span>
                ))
                : <span className="recipe-prompt-step">No reusable steps</span>}
            </div>
            <div className="recipe-prompt-actions">
              <button type="button" className="recipe-prompt-btn primary" disabled={recipeBusy} onClick={() => handleRecipeDecision(true)}>
                <Check size={13} /> Save
              </button>
              <button type="button" className="recipe-prompt-btn" disabled={recipeBusy} onClick={() => handleRecipeDecision(false)}>
                <X size={13} /> Discard
              </button>
            </div>
          </div>
        )}

        {isDraggingOver && (
          <div className="command-dropzone-overlay">
            <div className="command-dropzone-icon-row">
              <Film size={24} />
              <ImageIcon size={24} />
              <Music size={24} />
            </div>
            <span className="command-dropzone-text">Drop videos or images to reference in AiCut</span>
          </div>
        )}

        <input
          ref={fileInputRef}
          type="file"
          multiple
          accept="video/*,image/*,audio/*"
          style={{ display: 'none' }}
          onChange={handleFileInputChange}
        />

        <div
          className="command-stack"
          onDragOver={(e) => { e.preventDefault(); setIsDraggingOver(true); }}
          onDragLeave={(e) => { e.preventDefault(); setIsDraggingOver(false); }}
          onDrop={(e) => {
            e.preventDefault();
            setIsDraggingOver(false);
            if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
              const paths: string[] = [];
              for (let i = 0; i < e.dataTransfer.files.length; i++) {
                const f = e.dataTransfer.files[i];
                const p = (f as any).path || f.name;
                if (p) paths.push(p);
              }
              addAttachedFiles(paths);
            }
          }}
        >
          <div className="command-input" onClick={() => inputRef.current?.focus()}>
            {attachedFiles.length > 0 && (
              <div className="command-attachments-tray">
                {attachedFiles.map((file) => (
                  <div key={file.path} className={`command-attachment-chip ${file.type}`} title={file.path}>
                    {file.previewUrl ? (
                      <img src={file.previewUrl} alt="" className="command-attachment-thumb" />
                    ) : file.type === 'video' ? (
                      <Film size={13} />
                    ) : file.type === 'audio' ? (
                      <Music size={13} />
                    ) : (
                      <ImageIcon size={13} />
                    )}
                    <span className="command-attachment-name">{file.name}</span>
                    <button
                      type="button"
                      className="command-attachment-remove"
                      onClick={(e) => {
                        e.stopPropagation();
                        removeAttachedFile(file.path);
                      }}
                      title="Remove file"
                    >
                      <X size={11} />
                    </button>
                  </div>
                ))}
              </div>
            )}
            <textarea
              ref={inputRef}
              rows={1}
              value={question}
              onChange={handleInputChange}
              placeholder={
                isRecording
                  ? assemblyaiApiKey || assemblyaiApiKeyRef.current
                    ? assemblyaiVoiceMode === 'agent'
                      ? "⚡ AssemblyAI Voice Agent listening... (Win+Space)"
                      : "🎙️ AssemblyAI Realtime STT listening... (Win+Space)"
                    : "Listening... click mic to stop (Win+Space)"
                  : isTranscribing
                    ? "Transcribing voice with Universal-3 Pro..."
                    : assemblyaiApiKey || assemblyaiApiKeyRef.current
                      ? `Ask anything or speak (Win+Space) • AssemblyAI ${assemblyaiVoiceMode === 'agent' ? 'Voice Agent' : 'Realtime STT'}`
                      : "Ask anything... (Win+Space to speak)"
              }
              disabled={isTranscribing}
              autoFocus
              onKeyDown={(event) => {
                if ((event.key === ' ' || event.code === 'Space') && event.metaKey) {
                  event.preventDefault();
                  if (!isRunning && !isTranscribing) {
                    toggleRecording();
                  }
                  return;
                }
                if (event.key === 'Enter' && !event.shiftKey) {
                  event.preventDefault();
                  void submit(event);
                }
              }}
            />
            <div className="command-input-actions">
              <div className="command-input-actions-left">
                <button
                  type="button"
                  className={`command-attach-btn ${attachedFiles.length > 0 ? 'has-attachments' : ''}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    fileInputRef.current?.click();
                  }}
                  disabled={isRunning || isTranscribing}
                  title="Attach video or image reference (or drag & drop)"
                >
                  <Paperclip size={16} />
                </button>
                <button
                  type="button"
                  className={`command-websearch-btn ${webSearchEnabled ? 'active' : ''}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    const nextEnabled = !webSearchEnabled;
                    setWebSearchEnabled(nextEnabled);
                    if (nextEnabled) {
                      setAgentModeEnabled(false);
                    }
                  }}
                  disabled={isRunning || isTranscribing}
                  title="Toggle Web Search"
                >
                  <Globe size={16} />
                </button>
                <button
                  type="button"
                  className={`command-agent-btn ${agentModeEnabled ? 'active' : ''}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    const nextEnabled = !agentModeEnabled;
                    setAgentModeEnabled(nextEnabled);
                    if (nextEnabled) {
                      setWebSearchEnabled(false);
                    }
                  }}
                  disabled={isRunning || isTranscribing}
                  title="Toggle Agent Automation"
                >
                  <Bot size={16} />
                </button>
                <button
                  type="button"
                  className="command-agent-btn"
                  onClick={(e) => {
                    e.stopPropagation();
                    void openNotebookWindow();
                  }}
                  disabled={isRunning || isTranscribing}
                  title="Open OKF Notebook Hub"
                >
                  <BookOpen size={16} />
                </button>
              </div>
              <div className="command-input-actions-right">
                <button
                  type="button"
                  className={`command-mic-btn ${isRecording ? 'recording' : ''} ${isTranscribing ? 'loading' : ''}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    toggleRecording();
                  }}
                  disabled={isRunning || isTranscribing}
                  title={isRecording ? "Stop recording (Win+Space)" : "Record voice command (Win+Space)"}
                >
                  {isTranscribing ? (
                    <Loader2 className="spin" size={16} />
                  ) : isRecording ? (
                    <div className="audio-wave">
                      <div className="audio-wave-bar"></div>
                      <div className="audio-wave-bar"></div>
                      <div className="audio-wave-bar"></div>
                    </div>
                  ) : (
                    <Mic size={16} />
                  )}
                </button>
                <button
                  className={`command-send ${isRunning ? 'stopping' : ''}`}
                  type={isRunning ? 'button' : 'submit'}
                  disabled={isTranscribing || (!isRunning && question.trim().length === 0)}
                  onClick={(event) => {
                    if (!isRunning) return;
                    event.preventDefault();
                    event.stopPropagation();
                    stopCurrentRun();
                  }}
                  title={isRunning ? 'Stop desktop task' : 'Send'}
                >
                  {isRunning ? <Square size={14} fill="currentColor" /> : <ArrowUp size={18} />}
                </button>
              </div>
            </div>
          </div>

          {(webSearchEnabled || agentModeEnabled) && isRunning && (
            <div className="command-progress-bar-container">
              <div className="command-progress-bar-fill" />
              <div className="command-progress-status-text">
                {agentModeEnabled ? <Bot size={12} className="spin" /> : <Globe size={12} className="spin" />}
                <span>{agentModeEnabled ? 'Agent Automation Active...' : 'Web Intelligence Search Active...'}</span>
              </div>
            </div>
          )}

          {showStatus && (
            <div className="command-result-container">
              {showSummaryBubble && (
                <div className="command-summary-bubble">
                  <img src="/blinky_mascot_logo.png" className="summary-sparkle" style={{ height: 24, objectFit: 'contain' }} alt="Blinky" />
                  <div className="command-summary-text-container">
                    <span className="command-status">
                      <ReactMarkdown remarkPlugins={[remarkGfm]} components={markdownComponents as any}>
                        {preprocessMarkdown(status)}
                      </ReactMarkdown>
                    </span>
                  </div>
                </div>
              )}

              {steps.length > 0 && (
                <div className="command-steps-panel">
                  <h3>Action Guide</h3>
                  <ul className={`steps ${steps.length === 1 ? 'steps-single' : ''}`}>
                    {steps.map((step, idx) => (
                      <li
                        className={[
                          idx === steps.length - 1 ? 'guide-step-current' : 'guide-step-completed',
                          steps.length === 1 ? 'guide-step-single' : '',
                        ].filter(Boolean).join(' ')}
                        key={`${step.step || idx}-${step.instruction}-${step.target_text}`}
                      >
                        {steps.length > 1 && <span>{idx + 1}</span>}
                        <div>
                          <p>{step.instruction}</p>
                        </div>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}
        </div>
      </form>

      {showWaModal && (
        <div className="wa-modal-backdrop" onClick={() => setShowWaModal(false)}>
          <div className="wa-modal-card" onClick={(e) => e.stopPropagation()}>
            <div className="wa-modal-header">
              <h3>WhatsApp Connection</h3>
              <button
                type="button"
                className="wa-modal-close"
                onClick={() => setShowWaModal(false)}
              >
                <X size={16} />
              </button>
            </div>
            <div className="wa-modal-content">
              {waStatus === 'loading' && (
                <div className="wa-disconnected">
                  <div className="wa-loader">
                    <Loader2 className="spin" size={16} />
                    <span>Loading WhatsApp status...</span>
                  </div>
                  <button
                    type="button"
                    className="wa-btn wa-btn-logout"
                    onClick={logoutWhatsApp}
                    disabled={isWaActionLoading}
                  >
                    {isWaActionLoading ? <Loader2 className="spin" size={14} /> : 'Logout WhatsApp'}
                  </button>
                </div>
              )}

              {waStatus === 'disconnected' && (
                <div className="wa-disconnected">
                  <p className="wa-help-text">Connect to summarize group or direct chats using AI commands.</p>
                  <button
                    type="button"
                    className="wa-btn wa-btn-connect"
                    onClick={() => connectWhatsApp()}
                    disabled={isWaActionLoading}
                  >
                    {isWaActionLoading ? <Loader2 className="spin" size={14} /> : 'Connect WhatsApp'}
                  </button>
                </div>
              )}

              {waStatus === 'qr' && (
                <div className="wa-qr-container">
                  <p className="wa-scan-instruction">Scan this QR code with WhatsApp Linked Devices:</p>
                  <div className="wa-qr-canvas-wrapper">
                    <canvas ref={waCanvasRef} className="wa-qr-canvas" />
                    {isWaActionLoading && (
                      <div className="wa-qr-overlay">
                        <Loader2 className="spin" size={24} />
                      </div>
                    )}
                  </div>
                  <button
                    type="button"
                    className="wa-btn wa-btn-cancel"
                    onClick={logoutWhatsApp}
                    disabled={isWaActionLoading}
                  >
                    Cancel Connection
                  </button>
                </div>
              )}

              {waStatus === 'connected' && (
                <div className="wa-connected">
                  <div className="wa-status-badge">
                    <Check size={14} className="wa-check-icon" />
                    <span>WhatsApp Connected</span>
                  </div>
                  <button
                    type="button"
                    className="wa-btn wa-btn-logout"
                    onClick={logoutWhatsApp}
                    disabled={isWaActionLoading}
                  >
                    {isWaActionLoading ? <Loader2 className="spin" size={14} /> : 'Disconnect Account'}
                  </button>
                </div>
              )}

              {waStatus === 'error' && (
                <div className="wa-error-container">
                  <p className="wa-error-msg">{waError || 'An error occurred'}</p>
                  <button
                    type="button"
                    className="wa-btn wa-btn-retry"
                    onClick={() => connectWhatsApp()}
                    disabled={isWaActionLoading}
                  >
                    Retry Connection
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {showMobileModal && (
        <div className="wa-modal-backdrop" onClick={() => setShowMobileModal(false)}>
          <div className="wa-modal-card" onClick={(e) => e.stopPropagation()}>
            <div className="wa-modal-header">
              <h3>Connect Mobile</h3>
              <button
                type="button"
                className="wa-modal-close"
                onClick={() => setShowMobileModal(false)}
              >
                <X size={16} />
              </button>
            </div>
            <div className="wa-modal-content">
              {pairingLoading && !pairingPayload && (
                <div className="wa-disconnected">
                  <div className="wa-loader">
                    <Loader2 className="spin" size={16} />
                    <span>Preparing pairing code...</span>
                  </div>
                </div>
              )}

              {pairingError && (
                <div className="wa-error-container">
                  <p className="wa-error-msg">{pairingError}</p>
                  <button
                    type="button"
                    className="wa-btn wa-btn-retry"
                    onClick={() => loadPairingPayload()}
                    disabled={pairingLoading}
                  >
                    Retry
                  </button>
                </div>
              )}

              {pairingPayload && !pairingError && (
                <div className="wa-qr-container">
                  <p className="wa-scan-instruction">Scan with the Blinky mobile app (QR tab):</p>
                  {pairingPayload.ips.length > 1 && (
                    <div className="pairing-ip-row">
                      <span className="wa-help-text">PC IP:</span>
                      <select
                        className="pairing-ip-select"
                        value={pairingIp}
                        onChange={(e) => setPairingIp(e.target.value)}
                      >
                        {pairingPayload.ips.map((ip) => (
                          <option key={ip} value={ip}>{ip}</option>
                        ))}
                      </select>
                    </div>
                  )}
                  <div className="wa-qr-canvas-wrapper">
                    <canvas ref={mobileCanvasRef} className="wa-qr-canvas" />
                    {pairingLoading && (
                      <div className="wa-qr-overlay">
                        <Loader2 className="spin" size={24} />
                      </div>
                    )}
                  </div>
                  {pairingPayload.ips.length === 0 ? (
                    <p className="wa-error-msg">No LAN address detected. Enter the PC IP manually in the app (see ./setup-mobile.sh output).</p>
                  ) : (
                    <p className="wa-help-text">Or enter manually: IP {pairingIp} :{pairingPayload.ws_port}, then Establish Link.</p>
                  )}
                  <p className="wa-help-text pairing-warning">Anyone who scans this can control this PC on your LAN.</p>
                  <button
                    type="button"
                    className="wa-btn wa-btn-cancel"
                    onClick={handleRegenerateToken}
                    disabled={pairingLoading}
                  >
                    {pairingLoading ? <Loader2 className="spin" size={14} /> : 'Regenerate code'}
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {showSettings && (
        <div className="settings-modal-backdrop" onClick={() => setShowSettings(false)}>
          <div className="settings-modal-dialog" onClick={(e) => e.stopPropagation()}>
            {/* Header */}
            <div className="settings-modal-header">
              <div className="settings-modal-header-left">
                <div className="settings-about-logo" style={{ width: '32px', height: '32px', borderRadius: '8px' }}>
                  <Sliders size={16} />
                </div>
                <div>
                  <h3>Settings &amp; Intelligence</h3>
                  <p style={{ margin: 0, fontSize: '11px', color: '#94a3b8' }}>
                    Multi-agent orchestrator, endpoints, and credentials
                  </p>
                </div>
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                {pingTesting && (
                  <span className="settings-ping-chip" style={{ background: 'rgba(255, 90, 54, 0.15)', color: '#ff8b6a' }}>
                    <Loader2 className="spin" size={12} /> Pinging...
                  </span>
                )}
                {pingResult && !pingTesting && (
                  <span className={`settings-ping-chip ${pingResult.ok ? 'success' : 'error'}`}>
                    {pingResult.ok ? (
                      <>⚡ {pingResult.latency_ms}ms ({pingResult.provider})</>
                    ) : (
                      <>❌ Ping Failed</>
                    )}
                  </span>
                )}
                <button
                  type="button"
                  className="settings-modal-close"
                  onClick={() => setShowSettings(false)}
                  title="Close Settings (Esc)"
                >
                  <X size={16} />
                </button>
              </div>
            </div>

            {/* Body */}
            <div className="settings-modal-body">
              {/* Sidebar */}
              <div className="settings-modal-sidebar">
                <button
                  type="button"
                  className={`settings-sidebar-btn ${settingsTab === 'ai' ? 'active' : ''}`}
                  onClick={() => setSettingsTab('ai')}
                >
                  <Bot size={15} />
                  <span>AI &amp; Model Intelligence</span>
                </button>
                <button
                  type="button"
                  className={`settings-sidebar-btn ${settingsTab === 'mobile' ? 'active' : ''}`}
                  onClick={() => setSettingsTab('mobile')}
                >
                  <Smartphone size={15} />
                  <span>Mobile Companion</span>
                </button>
                <button
                  type="button"
                  className={`settings-sidebar-btn ${settingsTab === 'shortcuts' ? 'active' : ''}`}
                  onClick={() => setSettingsTab('shortcuts')}
                >
                  <Command size={15} />
                  <span>Keybindings</span>
                </button>
                <button
                  type="button"
                  className={`settings-sidebar-btn ${settingsTab === 'about' ? 'active' : ''}`}
                  onClick={() => setSettingsTab('about')}
                >
                  <Info size={15} />
                  <span>About &amp; System</span>
                </button>
              </div>

              {/* Content Area */}
              <div className="settings-modal-content">
                {/* TAB 1: AI & MODEL INTELLIGENCE */}
                {settingsTab === 'ai' && (
                  <>
                    {/* LEVEL 1 CARD: Fast / Triage Model */}
                    <div className="settings-section-card settings-agent-card level1-active">
                      <div className="settings-section-title">
                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                          <Zap size={16} style={{ color: '#ff5a36' }} />
                          <span>Level 1: Fast / Triage Model</span>
                        </div>
                        <span className="agent-badge-pill ember">Low Latency • Triage</span>
                      </div>
                      <p className="settings-help-text">
                        Handles simple commands, quick classifications, and rapid UI actions. Select any local Ollama model or online API.
                      </p>

                      <div className="settings-input-group">
                        <label className="settings-label">Level 1 Provider</label>
                        <div className="settings-provider-grid">
                          <div
                            className={`provider-grid-item ${provider === 'ollama' ? 'active' : ''}`}
                            onClick={() => updateProvider('ollama')}
                          >
                            <Cpu size={15} />
                            <span className="provider-grid-item-label">Ollama (Local)</span>
                          </div>
                          <div
                            className={`provider-grid-item ${provider === 'groq' ? 'active' : ''}`}
                            onClick={() => updateProvider('groq')}
                          >
                            <Zap size={15} />
                            <span className="provider-grid-item-label">Groq</span>
                          </div>
                          <div
                            className={`provider-grid-item ${provider === 'openrouter' ? 'active' : ''}`}
                            onClick={() => updateProvider('openrouter')}
                          >
                            <Globe size={15} />
                            <span className="provider-grid-item-label">OpenRouter</span>
                          </div>
                          <div
                            className={`provider-grid-item ${provider === 'nanogpt' ? 'active' : ''}`}
                            onClick={() => updateProvider('nanogpt')}
                          >
                            <Sparkles size={15} />
                            <span className="provider-grid-item-label">NanoGPT</span>
                          </div>
                          <div
                            className={`provider-grid-item ${provider === 'gemini' ? 'active' : ''}`}
                            onClick={() => updateProvider('gemini')}
                          >
                            <Brain size={15} />
                            <span className="provider-grid-item-label">Google Gemini</span>
                          </div>
                          <div
                            className={`provider-grid-item ${provider === 'custom' ? 'active' : ''}`}
                            onClick={() => updateProvider('custom')}
                          >
                            <Wrench size={15} />
                            <span className="provider-grid-item-label">Custom API</span>
                          </div>
                        </div>
                      </div>

                      {/* Model Selector & Search for Level 1 */}
                      <div className="settings-input-group">
                        <div className="settings-input-header">
                          <label className="settings-label">Level 1 Model</label>
                          <button
                            type="button"
                            className="settings-btn-action settings-btn-secondary"
                            style={{ padding: '3px 8px', fontSize: '10.5px' }}
                            onClick={() => void refreshAgent1Models()}
                            disabled={agent1ModelsLoading}
                          >
                            <RefreshCw className={agent1ModelsLoading ? 'spin' : ''} size={11} />
                            <span>{agent1ModelsLoading ? 'Fetching...' : 'Sync Models'}</span>
                          </button>
                        </div>

                        <div className={`settings-search-container ${isAgent1SearchOpen ? 'is-open' : ''}`}>
                          <div className="settings-model-selector-row">
                            <div className="settings-model-info">
                              <span className="settings-model-name">{agent1Model}</span>
                              <span className="settings-model-sub">Provider: {provider.toUpperCase()}</span>
                            </div>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                              <button
                                type="button"
                                className="settings-btn-action"
                                onClick={() => setIsAgent1SearchOpen(!isAgent1SearchOpen)}
                              >
                                <Search size={12} />
                                <span>{isAgent1SearchOpen ? 'Close Search' : 'Change Model'}</span>
                              </button>
                              <button
                                type="button"
                                className="settings-btn-action settings-btn-secondary"
                                onClick={() =>
                                  handleTestPing(
                                    provider,
                                    provider === 'groq'
                                      ? groqApiKey
                                      : provider === 'deepseek'
                                      ? deepseekApiKey
                                      : provider === 'openrouter'
                                      ? openrouterApiKey
                                      : provider === 'nanogpt'
                                      ? nanogptApiKey
                                      : customApiKey,
                                    agent1Model,
                                    customUrl
                                  )
                                }
                                disabled={pingTesting}
                              >
                                ⚡ Ping
                              </button>
                            </div>
                          </div>

                          {isAgent1SearchOpen && (
                            <div className="settings-search-dropdown-menu">
                              <input
                                type="text"
                                className="settings-text-input"
                                placeholder="Search Level 1 models (e.g. gemma3:4b, llama-3.1)..."
                                value={agent1SearchQuery}
                                onChange={(e) => setAgent1SearchQuery(e.target.value)}
                                autoFocus
                              />
                              <div style={{ display: 'flex', flexDirection: 'column', gap: '3px', marginTop: '4px' }}>
                                {agent1ModelsList
                                  .filter((m) =>
                                    m.id.toLowerCase().includes(agent1SearchQuery.toLowerCase()) ||
                                    (m.name && m.name.toLowerCase().includes(agent1SearchQuery.toLowerCase()))
                                  )
                                  .slice(0, 15)
                                  .map((m) => (
                                    <div
                                      key={m.id}
                                      className={`settings-search-item ${agent1Model === m.id ? 'selected' : ''}`}
                                      onClick={() => {
                                        updateAgent1Model(m.id);
                                        setIsAgent1SearchOpen(false);
                                      }}
                                    >
                                      <div>
                                        <div style={{ fontWeight: 600, display: 'flex', alignItems: 'center', gap: '8px' }}>
                                          <span>{m.name || m.id}</span>
                                          {m.badge && (
                                            <span className={`auth-pill ${m.isInstalled ? 'connected' : ''}`} style={{ fontSize: '9.5px', padding: '1px 6px' }}>
                                              {m.badge}
                                            </span>
                                          )}
                                        </div>
                                        <div style={{ fontSize: '10.5px', color: '#94a3b8', marginTop: '2px' }}>
                                          {m.desc || m.sizeGb || m.id}
                                        </div>
                                      </div>
                                      {agent1Model === m.id && <Check size={14} style={{ color: '#ff5a36' }} />}
                                    </div>
                                  ))}
                              </div>
                            </div>
                          )}
                        </div>
                      </div>
                    </div>

                    {/* LEVEL 2 CARD: Complex Reasoning & Deep Knowledge Model */}
                    <div className="settings-section-card settings-agent-card level2-active">
                      <div className="settings-section-title">
                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                          <Brain size={16} style={{ color: '#c084fc' }} />
                          <span>Level 2: Complex Reasoning &amp; Deep Knowledge Model</span>
                        </div>
                        <span className="agent-badge-pill violet">High Knowledge • Coding</span>
                      </div>
                      <p className="settings-help-text">
                        Escalates complex multi-step reasoning, deep coding, and document synthesis tasks. Select local Ollama or an external cloud provider.
                      </p>

                      <div className="settings-input-group">
                        <label className="settings-label">Level 2 Provider</label>
                        <div className="settings-provider-grid">
                          <div
                            className={`provider-grid-item ${level2Provider === 'ollama' ? 'active' : ''}`}
                            onClick={() => updateLevel2Provider('ollama')}
                          >
                            <Cpu size={15} />
                            <span className="provider-grid-item-label">Ollama (Local)</span>
                          </div>
                          <div
                            className={`provider-grid-item ${level2Provider === 'gemini' ? 'active' : ''}`}
                            onClick={() => updateLevel2Provider('gemini')}
                          >
                            <Brain size={15} />
                            <span className="provider-grid-item-label">Google Gemini</span>
                          </div>
                          <div
                            className={`provider-grid-item ${level2Provider === 'groq' ? 'active' : ''}`}
                            onClick={() => updateLevel2Provider('groq')}
                          >
                            <Zap size={15} />
                            <span className="provider-grid-item-label">Groq</span>
                          </div>
                          <div
                            className={`provider-grid-item ${level2Provider === 'openrouter' ? 'active' : ''}`}
                            onClick={() => updateLevel2Provider('openrouter')}
                          >
                            <Globe size={15} />
                            <span className="provider-grid-item-label">OpenRouter</span>
                          </div>
                          <div
                            className={`provider-grid-item ${level2Provider === 'nanogpt' ? 'active' : ''}`}
                            onClick={() => updateLevel2Provider('nanogpt')}
                          >
                            <Sparkles size={15} />
                            <span className="provider-grid-item-label">NanoGPT</span>
                          </div>
                          <div
                            className={`provider-grid-item ${level2Provider === 'deepseek' ? 'active' : ''}`}
                            onClick={() => updateLevel2Provider('deepseek')}
                          >
                            <Brain size={15} />
                            <span className="provider-grid-item-label">DeepSeek V3</span>
                          </div>
                        </div>
                      </div>

                      <div className="settings-input-group">
                        <div className="settings-input-header">
                          <label className="settings-label">Level 2 Model</label>
                          <button
                            type="button"
                            className="settings-btn-action settings-btn-secondary"
                            style={{ padding: '3px 8px', fontSize: '10.5px' }}
                            onClick={() => void refreshGeminiModels(level2Provider)}
                            disabled={geminiModelsLoading}
                          >
                            <RefreshCw className={geminiModelsLoading ? 'spin' : ''} size={11} />
                            <span>{geminiModelsLoading ? 'Fetching...' : 'Sync Models'}</span>
                          </button>
                        </div>

                        <div className={`settings-search-container ${isGeminiSearchOpen ? 'is-open' : ''}`}>
                          <div className="settings-model-selector-row">
                            <div className="settings-model-info">
                              <span className="settings-model-name">
                                {level2Provider === 'ollama' ? ollamaSecondaryModel : geminiModel}
                              </span>
                              <span className="settings-model-sub">
                                Provider: {level2Provider.toUpperCase()}
                              </span>
                            </div>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                              <button
                                type="button"
                                className="settings-btn-action"
                                onClick={() => setIsGeminiSearchOpen(!isGeminiSearchOpen)}
                              >
                                <Search size={12} />
                                <span>{isGeminiSearchOpen ? 'Close Search' : 'Change Model'}</span>
                              </button>
                              <button
                                type="button"
                                className="settings-btn-action settings-btn-secondary"
                                onClick={() =>
                                  handleTestPing(
                                    level2Provider,
                                    level2Provider === 'gemini'
                                      ? geminiApiKey
                                      : level2Provider === 'groq'
                                      ? groqApiKey
                                      : level2Provider === 'deepseek'
                                      ? deepseekApiKey
                                      : level2Provider === 'openrouter'
                                      ? openrouterApiKey
                                      : level2Provider === 'nanogpt'
                                      ? nanogptApiKey
                                      : customApiKey,
                                    level2Provider === 'ollama' ? ollamaSecondaryModel : geminiModel,
                                    customUrl
                                  )
                                }
                                disabled={pingTesting}
                              >
                                ⚡ Ping
                              </button>
                            </div>
                          </div>

                          {isGeminiSearchOpen && (
                            <div className="settings-search-dropdown-menu">
                              <input
                                type="text"
                                className="settings-text-input"
                                placeholder="Search Level 2 models (e.g. qwen3.5:9b, 2.5-flash, pro)..."
                                value={geminiSearchQuery}
                                onChange={(e) => setGeminiSearchQuery(e.target.value)}
                                autoFocus
                              />
                              <div style={{ display: 'flex', flexDirection: 'column', gap: '3px', marginTop: '4px' }}>
                                {(level2Provider === 'ollama' ? agent1ModelsList : geminiModelsList)
                                  .filter((m) =>
                                    m.id.toLowerCase().includes(geminiSearchQuery.toLowerCase()) ||
                                    (m.name && m.name.toLowerCase().includes(geminiSearchQuery.toLowerCase()))
                                  )
                                  .slice(0, 15)
                                  .map((m) => (
                                    <div
                                      key={m.id}
                                      className={`settings-search-item ${
                                        (level2Provider === 'ollama' ? ollamaSecondaryModel : geminiModel) === m.id ? 'selected' : ''
                                      }`}
                                      onClick={() => {
                                        if (level2Provider === 'ollama') {
                                          setOllamaSecondaryModel(m.id);
                                          localStorage.setItem('blinky_ollama_secondary_model', m.id);
                                          void saveSettings(
                                            provider,
                                            shortcut,
                                            sarvamApiKey,
                                            groqApiKey,
                                            deepseekApiKey,
                                            customUrl,
                                            customModel,
                                            customApiKey,
                                            assemblyaiApiKey,
                                            voiceProvider,
                                            geminiApiKey,
                                            openrouterApiKey,
                                            nanogptApiKey,
                                            ollamaModel,
                                            providerOrderRef.current.join(','),
                                            m.id
                                          );
                                        } else {
                                          updateGeminiModel(m.id);
                                        }
                                        setIsGeminiSearchOpen(false);
                                      }}
                                    >
                                      <div>
                                        <div style={{ fontWeight: 600, display: 'flex', alignItems: 'center', gap: '8px' }}>
                                          <span>{m.name || m.id}</span>
                                          {m.badge && (
                                            <span className={`auth-pill ${m.isInstalled ? 'connected' : ''}`} style={{ fontSize: '9.5px', padding: '1px 6px' }}>
                                              {m.badge}
                                            </span>
                                          )}
                                        </div>
                                        <div style={{ fontSize: '10.5px', color: '#94a3b8', marginTop: '2px' }}>
                                          {m.desc || m.sizeGb || m.id}
                                        </div>
                                      </div>
                                      {geminiModel === m.id && <Check size={14} style={{ color: '#c084fc' }} />}
                                    </div>
                                  ))}
                              </div>
                            </div>
                          )}
                        </div>
                      </div>
                    </div>

                    {/* Agent 3: Realtime Voice Intelligence */}
                    <div className="settings-section-card settings-agent-card">
                      <div className="settings-section-title">
                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                          <Mic size={16} style={{ color: '#4ade80' }} />
                          <span>Agent 3: Realtime Voice Intelligence</span>
                        </div>
                        <span className="agent-badge-pill emerald">Streaming STT + TTS</span>
                      </div>
                      <p className="settings-help-text">
                        Conversational voice streaming with real-time speech-to-text, audio chunking, and speech playback.
                      </p>

                      <div className="settings-provider-grid" style={{ gridTemplateColumns: '1fr 1fr' }}>
                        <div
                          className={`provider-grid-item ${voiceProvider === 'assemblyai' ? 'active' : ''}`}
                          onClick={() => updateVoiceProvider('assemblyai')}
                        >
                          <Zap size={16} />
                          <span className="provider-grid-item-label">AssemblyAI Realtime</span>
                          <span style={{ fontSize: '10px', color: '#94a3b8' }}>Conversational Voice Agent</span>
                        </div>
                        <div
                          className={`provider-grid-item ${voiceProvider === 'sarvam' ? 'active' : ''}`}
                          onClick={() => updateVoiceProvider('sarvam')}
                        >
                          <Volume2 size={16} />
                          <span className="provider-grid-item-label">Sarvam AI</span>
                          <span style={{ fontSize: '10px', color: '#94a3b8' }}>Multilingual Indian Accents</span>
                        </div>
                      </div>
                    </div>

                    {/* PROVIDER AUTH, PICKER & FALLBACK ORDER */}
                    {(() => {
                      const providerLabels: Record<string, string> = {
                    openrouter: 'OpenRouter',
                    nanogpt: 'NanoGPT',
                    ollama: 'Ollama (Local AI)',
                    gemini: 'Google Gemini',
                    groq: 'Groq',
                    deepseek: 'DeepSeek',
                    assemblyai: 'AssemblyAI (Voice)',
                    sarvam: 'Sarvam AI (Voice)',
                    custom: 'Custom Endpoint',
                  };

                  const getProviderStatus = (id: string): { configured: boolean; label: string } => {
                    switch (id) {
                      case 'openrouter':
                        return openrouterApiKey
                          ? { configured: true, label: 'Connected' }
                          : { configured: false, label: '1-Click Sign-In' };
                      case 'nanogpt':
                        return nanogptApiKey
                          ? { configured: true, label: 'Connected' }
                          : { configured: false, label: '1-Click Sign-In' };
                      case 'ollama':
                        return ollamaDetection?.available || (ollamaModel && providerOrder.includes('ollama'))
                          ? { configured: true, label: ollamaDetection?.models.length ? `${ollamaDetection.models.length} local model${ollamaDetection.models.length === 1 ? '' : 's'}` : ollamaModel || 'Local' }
                          : { configured: false, label: 'Auto-Detect' };
                      case 'gemini':
                        return geminiApiKey
                          ? { configured: true, label: 'Key Saved' }
                          : { configured: false, label: 'Manual Key' };
                      case 'groq':
                        return groqApiKey
                          ? { configured: true, label: 'Key Saved' }
                          : { configured: false, label: 'Manual Key' };
                      case 'deepseek':
                        return deepseekApiKey
                          ? { configured: true, label: 'Key Saved' }
                          : { configured: false, label: 'Manual Key' };
                      case 'assemblyai':
                        return assemblyaiApiKey
                          ? { configured: true, label: 'Key Saved' }
                          : { configured: false, label: 'Voice Key' };
                      case 'sarvam':
                        return sarvamApiKey
                          ? { configured: true, label: 'Key Saved' }
                          : { configured: false, label: 'Voice Key' };
                      case 'custom':
                        return customUrl
                          ? { configured: true, label: 'Endpoint Set' }
                          : { configured: false, label: 'Manual URL' };
                      default:
                        return { configured: false, label: '' };
                    }
                  };

                  const configuredNotInOrder = FALLBACK_AI_PROVIDERS.filter(
                    (id) => !providerOrder.includes(id) && getProviderStatus(id).configured
                  );

                  return (
                    <>
                      {/* 1. AI Priority & Fallback Order */}
                      <div className="settings-section-card auth-hero-card">
                        <div className="settings-input-header">
                          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                            <Sliders size={15} style={{ color: '#ff8b6a' }} />
                            <span style={{ fontWeight: 700, fontSize: '13px', color: '#f8fafc' }}>
                              AI Priority &amp; Fallback Order
                            </span>
                          </div>
                          <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
                            <button
                              type="button"
                              className="settings-guide-btn"
                              onClick={() => void openApiKeyGuide()}
                            >
                              <HelpCircle size={12} />
                              <span>Setup Guide</span>
                              <ExternalLink size={11} />
                            </button>
                            <button
                              type="button"
                              className="settings-btn-action"
                              style={{ padding: '4px 10px', fontSize: '11px' }}
                              onClick={() => setShowKeyPicker((prev) => !prev)}
                            >
                              <Plus size={12} />
                              <span>{showKeyPicker ? 'Hide Provider Menu' : 'Add Key / Provider'}</span>
                            </button>
                          </div>
                        </div>
                        <p className="settings-help-text" style={{ marginTop: '4px' }}>
                          Blinky tries <strong>#1 Primary</strong> first. If it hits a rate limit, quota error, or goes offline, it automatically falls back down your list (e.g., Gemini → Ollama).
                        </p>

                        {oauthNotice && (
                          <div className={`auth-notice-banner ${oauthNotice.kind}`}>
                            <span>{oauthNotice.text}</span>
                          </div>
                        )}

                        {pingResult && (
                          <div className={`auth-notice-banner ${pingResult.ok ? 'success' : 'error'}`}>
                            <span>
                              {pingResult.ok
                                ? `⚡ ${providerLabels[pingResult.provider] || pingResult.provider} (${pingResult.model}) responded in ${pingResult.latency_ms}ms.`
                                : `Ping failed for ${providerLabels[pingResult.provider] || pingResult.provider}: ${pingResult.error || 'Unknown error'}`}
                            </span>
                          </div>
                        )}

                        {providerOrder.length === 0 ? (
                          <div className="fallback-empty-state">
                            <span>No AI provider configured yet. Pick a 1-click sign-in or manual key below to get started.</span>
                          </div>
                        ) : (
                          <div className="fallback-order-list">
                            {providerOrder.map((provId, idx) => {
                              const st = getProviderStatus(provId);
                              return (
                                <div key={provId} className={`fallback-order-row ${idx === 0 ? 'primary' : ''}`}>
                                  <div className="fallback-order-left">
                                    <span className={`fallback-rank-badge ${idx === 0 ? 'primary' : ''}`}>
                                      {idx === 0 ? '#1 Primary' : `#${idx + 1} Fallback`}
                                    </span>
                                    <div className="fallback-provider-meta">
                                      <strong>{providerLabels[provId] || provId}</strong>
                                      <span className={`auth-pill ${st.configured ? 'connected' : ''}`}>
                                        {st.configured ? st.label : 'Needs key / Ollama'}
                                      </span>
                                    </div>
                                  </div>
                                  <div className="fallback-order-actions">
                                    <button
                                      type="button"
                                      className="fallback-icon-btn"
                                      title="Move up in priority"
                                      disabled={idx === 0}
                                      onClick={() => moveProviderInOrder(idx, -1)}
                                    >
                                      <ArrowUp size={12} />
                                    </button>
                                    <button
                                      type="button"
                                      className="fallback-icon-btn"
                                      title="Move down in priority"
                                      disabled={idx === providerOrder.length - 1}
                                      onClick={() => moveProviderInOrder(idx, 1)}
                                    >
                                      <ArrowDown size={12} />
                                    </button>
                                    <button
                                      type="button"
                                      className="settings-guide-btn compact"
                                      onClick={() => setSelectedKeyProvider(provId as any)}
                                      title="Configure this provider"
                                    >
                                      <span>Edit</span>
                                    </button>
                                    <button
                                      type="button"
                                      className="fallback-icon-btn danger"
                                      title="Remove from fallback order"
                                      onClick={() => removeProviderFromOrder(provId)}
                                    >
                                      <X size={12} />
                                    </button>
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        )}

                        {configuredNotInOrder.length > 0 && (
                          <div className="fallback-quick-adds">
                            <span className="settings-help-text" style={{ marginRight: '4px' }}>Ready to add to chain:</span>
                            {configuredNotInOrder.map((id) => (
                              <button
                                key={id}
                                type="button"
                                className="settings-guide-btn compact"
                                onClick={() => applyProviderOrder([...providerOrder, id])}
                              >
                                <Plus size={10} />
                                <span>{providerLabels[id]}</span>
                              </button>
                            ))}
                          </div>
                        )}
                      </div>

                      {/* 3. Focused Provider Setup Card */}
                      <div className="settings-section-card settings-key-card">
                        {selectedKeyProvider === 'openrouter' && (
                          <>
                            <div className="settings-input-header">
                              <label className="settings-label">
                                <LogIn size={14} style={{ color: '#4ade80' }} />
                                <span>OpenRouter Configuration</span>
                              </label>
                              <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
                                <button type="button" className="settings-guide-btn compact" onClick={() => void openApiKeyGuide('openrouter')}>
                                  <HelpCircle size={11} />
                                  <span>Guide</span>
                                </button>
                                {openrouterApiKey && (
                                  <button
                                    type="button"
                                    className="settings-btn-action"
                                    style={{ padding: '2px 8px', fontSize: '10px' }}
                                    onClick={() => handleTestPing('openrouter', openrouterApiKey, agent1Model)}
                                    disabled={pingTesting}
                                  >
                                    Test ⚡
                                  </button>
                                )}
                              </div>
                            </div>
                            <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', marginTop: '6px' }}>
                              <button
                                type="button"
                                className="auth-oauth-btn"
                                onClick={() => void handleStartOAuth('openrouter')}
                                disabled={oauthLoadingProvider !== null}
                              >
                                {oauthLoadingProvider === 'openrouter' ? <Loader2 className="spin" size={13} /> : <LogIn size={13} />}
                                <span>{openrouterApiKey ? 'Reconnect via Browser OAuth' : 'Sign in with OpenRouter'}</span>
                              </button>
                              {openrouterApiKey && (
                                <button
                                  type="button"
                                  className="settings-btn-action settings-btn-secondary"
                                  onClick={() => void handleSignOutOAuth('openrouter')}
                                >
                                  <LogOut size={12} />
                                  <span>Disconnect</span>
                                </button>
                              )}
                            </div>
                            <input
                              type="password"
                              className="settings-text-input"
                              style={{ marginTop: '8px' }}
                              placeholder="Or paste key manually (sk-or-v1-...)"
                              value={openrouterApiKey}
                              onChange={(e) => updateOpenrouterApiKey(e.target.value)}
                            />
                          </>
                        )}

                        {selectedKeyProvider === 'nanogpt' && (
                          <>
                            <div className="settings-input-header">
                              <label className="settings-label">
                                <LogIn size={14} style={{ color: '#7dd3fc' }} />
                                <span>NanoGPT Configuration</span>
                              </label>
                              <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
                                <button type="button" className="settings-guide-btn compact" onClick={() => void openApiKeyGuide('nanogpt')}>
                                  <HelpCircle size={11} />
                                  <span>Guide</span>
                                </button>
                                {nanogptApiKey && (
                                  <button
                                    type="button"
                                    className="settings-btn-action"
                                    style={{ padding: '2px 8px', fontSize: '10px' }}
                                    onClick={() => handleTestPing('nanogpt', nanogptApiKey, agent1Model)}
                                    disabled={pingTesting}
                                  >
                                    Test ⚡
                                  </button>
                                )}
                              </div>
                            </div>
                            <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', marginTop: '6px' }}>
                              <button
                                type="button"
                                className="auth-oauth-btn secondary"
                                onClick={() => void handleStartOAuth('nanogpt')}
                                disabled={oauthLoadingProvider !== null}
                              >
                                {oauthLoadingProvider === 'nanogpt' ? <Loader2 className="spin" size={13} /> : <LogIn size={13} />}
                                <span>{nanogptApiKey ? 'Reconnect via Browser OAuth' : 'Sign in with NanoGPT'}</span>
                              </button>
                              {nanogptApiKey && (
                                <button
                                  type="button"
                                  className="settings-btn-action settings-btn-secondary"
                                  onClick={() => void handleSignOutOAuth('nanogpt')}
                                >
                                  <LogOut size={12} />
                                  <span>Disconnect</span>
                                </button>
                              )}
                            </div>
                            <input
                              type="password"
                              className="settings-text-input"
                              style={{ marginTop: '8px' }}
                              placeholder="Or paste NanoGPT key manually (sk-nano-...)"
                              value={nanogptApiKey}
                              onChange={(e) => updateNanogptApiKey(e.target.value)}
                            />
                          </>
                        )}

                        {selectedKeyProvider === 'ollama' && (
                          <>
                            <div className="settings-input-header">
                              <label className="settings-label">
                                <Cpu size={14} style={{ color: '#4ade80' }} />
                                <span>Ollama (Local Zero-Key AI)</span>
                              </label>
                              <button type="button" className="settings-guide-btn compact" onClick={() => void openApiKeyGuide('ollama')}>
                                <HelpCircle size={11} />
                                <span>How to install Ollama?</span>
                              </button>
                            </div>
                            <div style={{ display: 'flex', gap: '8px', alignItems: 'center', marginTop: '6px', flexWrap: 'wrap' }}>
                              <button
                                type="button"
                                className="settings-btn-action"
                                onClick={() => void handleDetectOllama(true)}
                                disabled={ollamaDetecting}
                              >
                                {ollamaDetecting ? <Loader2 className="spin" size={12} /> : <RefreshCw size={12} />}
                                <span>{ollamaDetecting ? 'Detecting...' : 'Detect & Connect Local Models'}</span>
                              </button>
                              {ollamaDetection?.system_ram_gb ? (
                                <span className="settings-help-text" style={{ marginLeft: 'auto' }}>
                                  System RAM: {ollamaDetection.system_ram_gb.toFixed(1)} GB
                                </span>
                              ) : null}
                            </div>

                            {(() => {
                              const rec = getRecommendedOllamaModels(ollamaDetection?.system_ram_gb);
                              const optionsMap = new Map<string, string>();

                              // 1. Add detected installed models from Ollama daemon
                              if (ollamaDetection?.models && Array.isArray(ollamaDetection.models)) {
                                ollamaDetection.models.forEach((m) => {
                                  if (typeof m === 'string' && m.trim()) {
                                    optionsMap.set(m.trim(), `${m.trim()} (Installed ✓)`);
                                  }
                                });
                              }

                              // 2. Add standard catalog models if not already in optionsMap
                              DEFAULT_OLLAMA_CATALOG.forEach((m) => {
                                if (m && m.id && !optionsMap.has(m.id)) {
                                  const sizeStr = m.sizeGb ? ` (${m.sizeGb})` : '';
                                  optionsMap.set(m.id, `${m.id}${sizeStr}`);
                                }
                              });

                              // 3. Add current selections if not present
                              if (ollamaModel && typeof ollamaModel === 'string' && ollamaModel.trim() && !optionsMap.has(ollamaModel.trim())) {
                                optionsMap.set(ollamaModel.trim(), `${ollamaModel.trim()} (Current)`);
                              }
                              if (ollamaSecondaryModel && typeof ollamaSecondaryModel === 'string' && ollamaSecondaryModel.trim() && !optionsMap.has(ollamaSecondaryModel.trim())) {
                                optionsMap.set(ollamaSecondaryModel.trim(), `${ollamaSecondaryModel.trim()} (Current)`);
                              }

                              // 4. Default fallback recommendations
                              if (rec.primary && !optionsMap.has(rec.primary)) {
                                optionsMap.set(rec.primary, `${rec.primary} (${rec.primaryNote})`);
                              }
                              if (rec.secondary && !optionsMap.has(rec.secondary)) {
                                optionsMap.set(rec.secondary, `${rec.secondary} (${rec.secondaryNote})`);
                              }

                              const ollamaOptionsList = Array.from(optionsMap.entries());

                              return (
                                <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', marginTop: '10px' }}>
                                  {/* Layer 1: Primary Fast Model */}
                                  <div style={{ padding: '8px 10px', borderRadius: '8px', background: 'rgba(255,255,255,0.03)', border: '1px solid rgba(255,255,255,0.08)' }}>
                                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '6px' }}>
                                      <span className="settings-help-text" style={{ fontWeight: 600, color: '#e5e7eb' }}>
                                        Layer 1 — Primary Model (Fast, 500 MB–1 GB)
                                      </span>
                                      <button
                                        type="button"
                                        className="settings-guide-btn compact"
                                        onClick={() => {
                                          setOllamaModel(rec.primary);
                                          void saveSettings(
                                            provider, shortcut, sarvamApiKey, groqApiKey, deepseekApiKey,
                                            customUrl, customModel, customApiKey, assemblyaiApiKey,
                                            voiceProvider, geminiApiKey, openrouterApiKey, nanogptApiKey,
                                            rec.primary, providerOrderRef.current.join(',')
                                          );
                                        }}
                                      >
                                        <span>Recommended: {rec.primary} ({rec.primaryNote})</span>
                                      </button>
                                    </div>
                                    <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
                                      <select
                                        className="settings-select"
                                        style={{ flex: 1, minWidth: '150px' }}
                                        value={ollamaModel}
                                        onChange={(e) => {
                                          const val = e.target.value;
                                          setOllamaModel(val);
                                          setAgent1Model(val);
                                          void saveSettings(
                                            provider, shortcut, sarvamApiKey, groqApiKey, deepseekApiKey,
                                            customUrl, customModel, customApiKey, assemblyaiApiKey,
                                            voiceProvider, geminiApiKey, openrouterApiKey, nanogptApiKey,
                                            val, providerOrderRef.current.join(',')
                                          );
                                        }}
                                      >
                                        {ollamaOptionsList.map(([id, label]) => (
                                          <option key={id} value={id}>
                                            {label}
                                          </option>
                                        ))}
                                      </select>
                                      <button
                                        type="button"
                                        className="settings-btn-action"
                                        disabled={Boolean(ollamaPullingModel) || !ollamaModel.trim()}
                                        onClick={() => void handlePullOllamaModel(ollamaModel, 'primary')}
                                      >
                                        {ollamaPullingModel === ollamaModel.trim() ? <Loader2 className="spin" size={12} /> : <Download size={12} />}
                                        <span>{ollamaPullingModel === ollamaModel.trim() ? 'Downloading...' : 'Download'}</span>
                                      </button>
                                    </div>
                                  </div>

                                  {/* Layer 2: Secondary Higher-Knowledge Model */}
                                  <div style={{ padding: '8px 10px', borderRadius: '8px', background: 'rgba(255,255,255,0.03)', border: '1px solid rgba(255,255,255,0.08)' }}>
                                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '6px' }}>
                                      <span className="settings-help-text" style={{ fontWeight: 600, color: '#e5e7eb' }}>
                                        Layer 2 — Secondary Model (Higher Knowledge, ~4 GB)
                                      </span>
                                      <button
                                        type="button"
                                        className="settings-guide-btn compact"
                                        onClick={() => {
                                          setOllamaSecondaryModel(rec.secondary);
                                          localStorage.setItem('blinky_ollama_secondary_model', rec.secondary);
                                          void saveSettings(
                                            provider, shortcut, sarvamApiKey, groqApiKey, deepseekApiKey,
                                            customUrl, customModel, customApiKey, assemblyaiApiKey,
                                            voiceProvider, geminiApiKey, openrouterApiKey, nanogptApiKey,
                                            ollamaModel, providerOrderRef.current.join(','), rec.secondary
                                          );
                                        }}
                                      >
                                        <span>Recommended: {rec.secondary} ({rec.secondaryNote})</span>
                                      </button>
                                    </div>
                                    <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
                                      <select
                                        className="settings-select"
                                        style={{ flex: 1, minWidth: '150px' }}
                                        value={ollamaSecondaryModel}
                                        onChange={(e) => {
                                          const val = e.target.value;
                                          setOllamaSecondaryModel(val);
                                          localStorage.setItem('blinky_ollama_secondary_model', val);
                                          void saveSettings(
                                            provider, shortcut, sarvamApiKey, groqApiKey, deepseekApiKey,
                                            customUrl, customModel, customApiKey, assemblyaiApiKey,
                                            voiceProvider, geminiApiKey, openrouterApiKey, nanogptApiKey,
                                            ollamaModel, providerOrderRef.current.join(','), val
                                          );
                                        }}
                                      >
                                        {ollamaOptionsList.map(([id, label]) => (
                                          <option key={id} value={id}>
                                            {label}
                                          </option>
                                        ))}
                                      </select>
                                      <button
                                        type="button"
                                        className="settings-btn-action"
                                        disabled={Boolean(ollamaPullingModel) || !ollamaSecondaryModel.trim()}
                                        onClick={() => void handlePullOllamaModel(ollamaSecondaryModel, 'secondary')}
                                      >
                                        {ollamaPullingModel === ollamaSecondaryModel.trim() ? <Loader2 className="spin" size={12} /> : <Download size={12} />}
                                        <span>{ollamaPullingModel === ollamaSecondaryModel.trim() ? 'Downloading...' : 'Download'}</span>
                                      </button>
                                    </div>
                                  </div>
                                </div>
                              );
                            })()}
                            {ollamaDetection?.available && ollamaDetection.models.length > 0 && (
                              <div className="fallback-quick-adds" style={{ marginTop: '8px' }}>
                                <span className="settings-help-text">Detected:</span>
                                {ollamaDetection.models.slice(0, 6).map((m) => (
                                  <button
                                    key={m}
                                    type="button"
                                    className={`settings-guide-btn compact ${ollamaModel === m ? 'active' : ''}`}
                                    onClick={() => {
                                      setOllamaModel(m);
                                      void saveSettings(
                                        provider,
                                        shortcut,
                                        sarvamApiKey,
                                        groqApiKey,
                                        deepseekApiKey,
                                        customUrl,
                                        customModel,
                                        customApiKey,
                                        assemblyaiApiKey,
                                        voiceProvider,
                                        geminiApiKey,
                                        openrouterApiKey,
                                        nanogptApiKey,
                                        m,
                                        providerOrderRef.current.join(',')
                                      );
                                    }}
                                  >
                                    <span>{m}</span>
                                  </button>
                                ))}
                              </div>
                            )}
                          </>
                        )}

                        {selectedKeyProvider === 'gemini' && (
                          <>
                            <div className="settings-input-header">
                              <label className="settings-label">
                                <Brain size={14} style={{ color: '#c084fc' }} />
                                <span>Google Gemini API Key</span>
                              </label>
                              <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
                                <button type="button" className="settings-guide-btn compact" onClick={() => void openApiKeyGuide('gemini')}>
                                  <HelpCircle size={11} />
                                  <span>How to get a key?</span>
                                </button>
                                <button
                                  type="button"
                                  className="settings-btn-action"
                                  style={{ padding: '2px 8px', fontSize: '10px' }}
                                  onClick={() => handleTestPing('gemini', geminiApiKey, geminiModel)}
                                  disabled={pingTesting || !geminiApiKey}
                                >
                                  Test ⚡
                                </button>
                              </div>
                            </div>
                            <input
                              type="password"
                              className="settings-text-input"
                              placeholder="AIzaSy..."
                              value={geminiApiKey}
                              onChange={(e) => updateGeminiApiKey(e.target.value)}
                            />
                            <p className="settings-help-text">
                              Enables Gemini 2.5 Flash multimodal vision, Browser-Use, and Google Search grounding.
                            </p>
                          </>
                        )}

                        {selectedKeyProvider === 'groq' && (
                          <>
                            <div className="settings-input-header">
                              <label className="settings-label">
                                <Zap size={14} style={{ color: '#ff5a36' }} />
                                <span>Groq API Key</span>
                              </label>
                              <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
                                <button type="button" className="settings-guide-btn compact" onClick={() => void openApiKeyGuide('groq')}>
                                  <HelpCircle size={11} />
                                  <span>How to get a key?</span>
                                </button>
                                <button
                                  type="button"
                                  className="settings-btn-action"
                                  style={{ padding: '2px 8px', fontSize: '10px' }}
                                  onClick={() => handleTestPing('groq', groqApiKey, agent1Model)}
                                  disabled={pingTesting || !groqApiKey}
                                >
                                  Test ⚡
                                </button>
                              </div>
                            </div>
                            <input
                              type="password"
                              className="settings-text-input"
                              placeholder="gsk_..."
                              value={groqApiKey}
                              onChange={(e) => updateGroqApiKey(e.target.value)}
                            />
                            <p className="settings-help-text">
                              Powers ultra-fast token generation for UI clicking and screen guidance.
                            </p>
                          </>
                        )}

                        {selectedKeyProvider === 'deepseek' && (
                          <>
                            <div className="settings-input-header">
                              <label className="settings-label">
                                <Brain size={14} style={{ color: '#38bdf8' }} />
                                <span>DeepSeek API Key</span>
                              </label>
                              <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
                                <button type="button" className="settings-guide-btn compact" onClick={() => void openApiKeyGuide('deepseek')}>
                                  <HelpCircle size={11} />
                                  <span>How to get a key?</span>
                                </button>
                                <button
                                  type="button"
                                  className="settings-btn-action"
                                  style={{ padding: '2px 8px', fontSize: '10px' }}
                                  onClick={() => handleTestPing('deepseek', deepseekApiKey, 'deepseek-chat')}
                                  disabled={pingTesting || !deepseekApiKey}
                                >
                                  Test ⚡
                                </button>
                              </div>
                            </div>
                            <input
                              type="password"
                              className="settings-text-input"
                              placeholder="sk-..."
                              value={deepseekApiKey}
                              onChange={(e) => updateDeepseekApiKey(e.target.value)}
                            />
                            <p className="settings-help-text">
                              Powers deep reasoning actuator routines.
                            </p>
                          </>
                        )}

                        {selectedKeyProvider === 'assemblyai' && (
                          <>
                            <div className="settings-input-header">
                              <label className="settings-label">
                                <Mic size={14} style={{ color: '#4ade80' }} />
                                <span>AssemblyAI API Key (Agent 3 Voice)</span>
                              </label>
                              <button type="button" className="settings-guide-btn compact" onClick={() => void openApiKeyGuide('assemblyai')}>
                                <HelpCircle size={11} />
                                <span>How to get a key?</span>
                              </button>
                            </div>
                            <input
                              type="password"
                              className="settings-text-input"
                              placeholder="AssemblyAI Token..."
                              value={assemblyaiApiKey}
                              onChange={(e) => updateAssemblyaiApiKey(e.target.value)}
                            />
                            <p className="settings-help-text">
                              Enables bidirectional streaming voice conversations.
                            </p>
                          </>
                        )}

                        {selectedKeyProvider === 'sarvam' && (
                          <>
                            <div className="settings-input-header">
                              <label className="settings-label">
                                <Volume2 size={14} style={{ color: '#f59e0b' }} />
                                <span>Sarvam AI API Key (Agent 3 Voice)</span>
                              </label>
                              <button type="button" className="settings-guide-btn compact" onClick={() => void openApiKeyGuide('sarvam')}>
                                <HelpCircle size={11} />
                                <span>How to get a key?</span>
                              </button>
                            </div>
                            <input
                              type="password"
                              className="settings-text-input"
                              placeholder="Sarvam API Token..."
                              value={sarvamApiKey}
                              onChange={(e) => updateSarvamApiKey(e.target.value)}
                            />
                            <p className="settings-help-text">
                              Powers multilingual Indian voice synthesis and transcription.
                            </p>
                          </>
                        )}

                        {selectedKeyProvider === 'custom' && (
                          <>
                            <div className="settings-input-header">
                              <label className="settings-label">
                                <Wrench size={14} style={{ color: '#e2e8f0' }} />
                                <span>Custom OpenAI-Compatible Endpoint</span>
                              </label>
                            </div>
                            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                              <input
                                type="text"
                                className="settings-text-input"
                                placeholder="Endpoint URL (e.g. http://localhost:11434/v1)"
                                value={customUrl}
                                onChange={(e) => updateCustomUrl(e.target.value)}
                              />
                              <input
                                type="text"
                                className="settings-text-input"
                                placeholder="Model Identifier (e.g. llama3.2)"
                                value={customModel}
                                onChange={(e) => updateCustomModel(e.target.value)}
                              />
                              <input
                                type="password"
                                className="settings-text-input"
                                placeholder="API Key (optional for local servers)"
                                value={customApiKey}
                                onChange={(e) => updateCustomApiKey(e.target.value)}
                              />
                            </div>
                          </>
                        )}

                        {(FALLBACK_AI_PROVIDERS as readonly string[]).includes(selectedKeyProvider) && (
                          <div className="focused-provider-footer">
                            <button
                              type="button"
                              className="settings-btn-action"
                              onClick={() => applyProviderOrder([selectedKeyProvider, ...providerOrder.filter((p) => p !== selectedKeyProvider)], selectedKeyProvider)}
                            >
                              <ArrowUp size={12} />
                              <span>Set as #1 Primary</span>
                            </button>
                            {!providerOrder.includes(selectedKeyProvider) ? (
                              <button
                                type="button"
                                className="settings-btn-action settings-btn-secondary"
                                onClick={() => applyProviderOrder([...providerOrder, selectedKeyProvider])}
                              >
                                <Plus size={12} />
                                <span>Add as Fallback</span>
                              </button>
                            ) : (
                              <span className="auth-pill connected">
                                Position #{providerOrder.indexOf(selectedKeyProvider) + 1} in chain
                              </span>
                            )}
                          </div>
                        )}
                      </div>
                    </>
                  );
                })()}
                </>
                )}

                {/* TAB 3: MOBILE COMPANION */}
                {settingsTab === 'mobile' && (
                  <div className="settings-section-card" style={{ padding: '16px' }}>
                    <div className="settings-section-title">
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                        <Smartphone size={16} style={{ color: '#ff5a36' }} />
                        <span>Blinky Mobile Companion</span>
                      </div>
                      <span className="agent-badge-pill ember">Local Encrypted Link</span>
                    </div>

                    {pairingLoading && !pairingPayload && (
                      <div className="wa-disconnected" style={{ padding: '24px 0' }}>
                        <div className="wa-loader">
                          <Loader2 className="spin" size={18} />
                          <span>Preparing pairing credentials...</span>
                        </div>
                      </div>
                    )}

                    {pairingError && (
                      <div className="wa-error-container">
                        <p className="wa-error-msg">{pairingError}</p>
                        <button
                          type="button"
                          className="settings-btn-action"
                          onClick={() => loadPairingPayload()}
                          disabled={pairingLoading}
                        >
                          Retry Connection
                        </button>
                      </div>
                    )}

                    {pairingPayload && !pairingError && (
                      <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '12px', textAlign: 'center' }}>
                        <p style={{ margin: 0, fontSize: '12px', color: '#cbd5e1' }}>
                          Scan this QR code from your Blinky Mobile app (Pair tab):
                        </p>

                        {pairingPayload.ips.length > 1 && (
                          <div className="pairing-ip-row" style={{ alignSelf: 'center' }}>
                            <span className="wa-help-text">Host PC IP:</span>
                            <select
                              className="pairing-ip-select"
                              value={pairingIp}
                              onChange={(e) => setPairingIp(e.target.value)}
                            >
                              {pairingPayload.ips.map((ip) => (
                                <option key={ip} value={ip}>{ip}</option>
                              ))}
                            </select>
                          </div>
                        )}

                        <div className="wa-qr-canvas-wrapper" style={{ background: '#fff', padding: '10px', borderRadius: '12px' }}>
                          <canvas ref={mobileCanvasRef} className="wa-qr-canvas" />
                          {pairingLoading && (
                            <div className="wa-qr-overlay">
                              <Loader2 className="spin" size={24} />
                            </div>
                          )}
                        </div>

                        <p className="settings-help-text">
                          Manual address: IP <code style={{ color: '#38bdf8' }}>{pairingIp}</code>, Port <code style={{ color: '#38bdf8' }}>{pairingPayload.ws_port}</code>
                        </p>

                        <div style={{ display: 'flex', gap: '8px' }}>
                          <button
                            type="button"
                            className="settings-btn-action settings-btn-secondary"
                            onClick={handleRegenerateToken}
                            disabled={pairingLoading}
                          >
                            {pairingLoading ? <Loader2 className="spin" size={13} /> : 'Regenerate Code'}
                          </button>
                          <button
                            type="button"
                            className="settings-btn-action"
                            onClick={() => {
                              setShowSettings(false);
                              setShowWaModal(true);
                            }}
                          >
                            <MessageSquare size={13} />
                            <span>WhatsApp Bridge ({waStatus})</span>
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {/* TAB 4: SHORTCUTS */}
                {settingsTab === 'shortcuts' && (
                  <>
                    <div className="settings-section-card">
                      <div className="settings-section-title">
                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                          <Command size={16} style={{ color: '#ff5a36' }} />
                          <span>Global Summon Shortcut</span>
                        </div>
                        <span className="agent-badge-pill ember">System-Wide</span>
                      </div>
                      <p className="settings-help-text">
                        Press this key combination from any application on Windows to instantly summon Blinky.
                      </p>

                      <div className="settings-shortcut-grid">
                        <button
                          type="button"
                          className={`shortcut-pill-btn ${shortcut === 'Enter' ? 'active' : ''}`}
                          onClick={() => updateShortcut('Enter')}
                        >
                          <span>Ctrl + Shift + Enter</span>
                          {shortcut === 'Enter' && <Check size={14} />}
                        </button>
                        <button
                          type="button"
                          className={`shortcut-pill-btn ${shortcut === 'Space' ? 'active' : ''}`}
                          onClick={() => updateShortcut('Space')}
                        >
                          <span>Ctrl + Win + Space</span>
                          {shortcut === 'Space' && <Check size={14} />}
                        </button>
                      </div>
                    </div>

                    <div className="settings-section-card">
                      <div className="settings-section-title">
                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                          <Mic size={16} style={{ color: '#4ade80' }} />
                          <span>Push-To-Talk Voice Input</span>
                        </div>
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                        <div>
                          <div style={{ fontSize: '12px', fontWeight: 600, color: '#f1f5f9' }}>Hold Mic Button / Hotkey</div>
                          <div style={{ fontSize: '11px', color: '#94a3b8' }}>Streams speech directly to Blinky's voice pipeline</div>
                        </div>
                        <span className="agent-badge-pill emerald">Win + Space</span>
                      </div>
                    </div>

                    <div className="settings-section-card">
                      <div className="settings-section-title">
                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                          <X size={16} style={{ color: '#cbd5e1' }} />
                          <span>Dismiss &amp; Cancel</span>
                        </div>
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                        <div>
                          <div style={{ fontSize: '12px', fontWeight: 600, color: '#f1f5f9' }}>Escape Key</div>
                          <div style={{ fontSize: '11px', color: '#94a3b8' }}>Closes modals, dismisses result bubbles, or cancels autopilot</div>
                        </div>
                        <span className="agent-badge-pill" style={{ background: 'rgba(255, 255, 255, 0.1)', color: '#cbd5e1' }}>Esc</span>
                      </div>
                    </div>
                  </>
                )}

                {/* TAB 5: ABOUT */}
                {settingsTab === 'about' && (
                  <div className="settings-section-card settings-about-hero">
                    <div className="settings-about-logo">
                      <Bot size={28} />
                    </div>
                    <div>
                      <h3 style={{ margin: '0 0 4px 0', fontSize: '16px', color: '#fff', fontFamily: 'Astonpoliz, Okine Sans, sans-serif' }}>
                        Blinky Desktop
                      </h3>
                      <span className="agent-badge-pill ember">v1.0.0 Production</span>
                    </div>
                    <p style={{ margin: '4px 0 0 0', fontSize: '11.5px', color: '#94a3b8', maxWidth: '380px' }}>
                      The Vision-Guided Autonomous AI Companion for Windows. Unified multi-agent intelligence with local computer-use actuation and streaming voice.
                    </p>

                    <div className="settings-about-grid">
                      <div className="settings-about-stat">
                        <span className="settings-about-stat-label">UI Design System</span>
                        <span className="settings-about-stat-val">Ember &amp; Deep Space</span>
                      </div>
                      <div className="settings-about-stat">
                        <span className="settings-about-stat-label">Actuator Engine</span>
                        <span className="settings-about-stat-val">{provider.toUpperCase()} ({agent1Model})</span>
                      </div>
                      <div className="settings-about-stat">
                        <span className="settings-about-stat-label">Knowledge Engine</span>
                        <span className="settings-about-stat-val">Gemini ({geminiModel})</span>
                      </div>
                      <div className="settings-about-stat">
                        <span className="settings-about-stat-label">Voice Pipeline</span>
                        <span className="settings-about-stat-val">{voiceProvider === 'assemblyai' ? 'AssemblyAI Realtime' : 'Sarvam Multilingual'}</span>
                      </div>
                    </div>
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      )}
    </main>
  );
}
