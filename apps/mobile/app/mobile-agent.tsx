import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Alert, AppState, BackHandler, KeyboardAvoidingView, Modal, Platform, Pressable, ScrollView, StyleSheet, View, type ScrollViewInstance } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useFocusEffect, useRouter } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { Send, Settings, Square } from 'lucide-react-native';
import { Text, TextInput } from '@/components/AppText';
import { MainWindowActionButton, ScreenHeader } from '@/components/MobilePrimitives';
import { useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { fontWeight, iconSize, iconStroke, lineHeight, radius, spacing, typeScale } from '@/theme/tokens';
import { createExpoAgentServices } from '@/mobile-agent/expoServices';
import { createAgentController } from '@/mobile-agent/controller';
import type { AgentState } from '@/mobile-agent/controller';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent, subscribeMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { MAX_TEXT_BYTES, type WriteApproval } from '@/mobile-agent/workspace';
import type { MobileAgentMessage } from '@cindy/mobile-agent-runtime';

const makeStyles = (c: ThemeColors) => StyleSheet.create({
  safe: { flex: 1, backgroundColor: c.surface },
  content: { paddingHorizontal: spacing.lg, paddingBottom: spacing.xxl, gap: spacing.md },
  messages: { flex: 1 },
  message: { borderRadius: radius.container, padding: spacing.md, maxWidth: '92%' },
  user: { alignSelf: 'flex-end', backgroundColor: c.surfaceChip },
  assistant: { alignSelf: 'flex-start', backgroundColor: c.surfaceElevated, borderWidth: 1, borderColor: c.border },
  tool: { alignSelf: 'stretch', backgroundColor: c.surfaceChip, borderRadius: radius.control },
  messageText: { color: c.textPrimary, fontSize: typeScale.bodyLarge, lineHeight: lineHeight.bodyLarge, fontWeight: fontWeight.regular },
  meta: { color: c.textTertiary, fontSize: typeScale.caption, lineHeight: lineHeight.caption, fontWeight: fontWeight.regular, marginBottom: spacing.xs },
  empty: { color: c.textSecondary, fontSize: typeScale.body, lineHeight: lineHeight.body, textAlign: 'center', marginTop: spacing.xl },
  composer: { borderTopWidth: 1, borderTopColor: c.border, padding: spacing.md, gap: spacing.sm, backgroundColor: c.surface },
  input: { minHeight: 44, maxHeight: 140, borderWidth: 1, borderColor: c.border, borderRadius: radius.control, paddingHorizontal: spacing.md, paddingVertical: spacing.sm, color: c.textPrimary, fontSize: typeScale.body, lineHeight: lineHeight.body, backgroundColor: c.surfaceElevated },
  actions: { flexDirection: 'row', justifyContent: 'flex-end', gap: spacing.sm, alignItems: 'center', flexWrap: 'wrap' },
  iconButton: { width: 44, height: 44, borderRadius: radius.pill, alignItems: 'center', justifyContent: 'center', backgroundColor: c.cta },
  disabled: { opacity: 0.5 },
  settings: { padding: spacing.lg, gap: spacing.md },
  label: { color: c.textTertiary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption, fontWeight: fontWeight.regular },
  field: { color: c.textPrimary, fontSize: typeScale.bodySmall, borderWidth: 1, borderColor: c.border, borderRadius: radius.control, minHeight: 44, paddingHorizontal: spacing.md, paddingVertical: spacing.sm, backgroundColor: c.surfaceElevated },
  helper: { color: c.textSecondary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption, fontWeight: fontWeight.regular },
  notice: { color: c.textSecondary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption },
});

const EMPTY_STATE: AgentState = {
  ready: false,
  busy: false,
  settings: { baseUrl: 'https://api.openai.com/v1', model: '' },
  hasApiKey: false,
  messages: [],
  notice: null,
  errorDetail: null,
};

function textFor(message: MobileAgentMessage): string {
  return message.content.map(block => block.type === 'text' ? block.text : block.type === 'tool_call' ? `↳ ${block.name}` : block.content).join('\n');
}

export default function MobileAgentScreen() {
  const router = useRouter();
  const { t } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const [approval, setApproval] = useState<WriteApproval | null>(null);
  const approvalFinish = useRef<((accepted: boolean) => void) | null>(null);
  const requestApproval = useCallback((request: WriteApproval, signal?: AbortSignal): Promise<boolean> => {
    if (signal?.aborted) return Promise.resolve(false);
    return new Promise(resolve => {
      let settled = false;
      const finish = (accepted: boolean) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', cancel);
        approvalFinish.current = null;
        setApproval(null);
        resolve(accepted);
      };
      const cancel = () => finish(false);
      approvalFinish.current = finish;
      signal?.addEventListener('abort', cancel, { once: true });
      setApproval(request);
    });
  }, []);
  const owner = useSyncExternalStore(subscribeMobileAuthOwner, getMobileAuthOwner, getMobileAuthOwner);
  const ownerCurrent = Boolean(owner.accountId && owner.accountKey && !owner.switching && isMobileAuthOwnerCurrent(owner));
  const services = useMemo(() => ownerCurrent ? createExpoAgentServices(owner) : null, [owner.accountId, owner.accountKey, owner.generation, owner.switching, ownerCurrent]);
  const controller = useMemo(() => services ? createAgentController({
    store: services.store,
    workspace: services.workspace,
    approve: requestApproval,
    isCurrent: () => isMobileAuthOwnerCurrent(owner),
  }) : null, [services, requestApproval, owner]);
  const state = useSyncExternalStore(
    controller?.subscribe ?? (() => () => {}),
    controller?.getSnapshot ?? (() => EMPTY_STATE),
    controller?.getSnapshot ?? (() => EMPTY_STATE),
  );
  const [draft, setDraft] = useState('');
  const [showSettings, setShowSettings] = useState(false);
  const [baseUrl, setBaseUrl] = useState('https://api.openai.com/v1');
  const [model, setModel] = useState('');
  const [apiKey, setApiKey] = useState('');
  const scrollRef = useRef<ScrollViewInstance>(null);
  const stop = useCallback(() => {
    controller?.cancel();
    approvalFinish.current?.(false);
    setApiKey('');
  }, [controller]);
  useEffect(() => {
    if (!controller) return undefined;
    void controller.initialize();
    return () => { controller.dispose(); };
  }, [controller]);
  useFocusEffect(useCallback(() => stop, [stop]));
  useEffect(() => {
    const subscription = AppState.addEventListener('change', next => { if (next !== 'active') stop(); });
    return () => subscription.remove();
  }, [stop]);
  useEffect(() => {
    if (!showSettings) return;
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => { setApiKey(''); setShowSettings(false); return true; });
    return () => subscription.remove();
  }, [showSettings]);
  useEffect(() => { setBaseUrl(state.settings.baseUrl); setModel(state.settings.model); }, [state.settings.baseUrl, state.settings.model]);
  useEffect(() => { scrollRef.current?.scrollToEnd({ animated: true }); }, [state.messages.length, state.busy]);
  const save = async () => {
    const saved = await controller?.saveSettings({ baseUrl, model }, apiKey || undefined);
    if (saved) { setApiKey(''); setShowSettings(false); }
  };
  const clear = () => Alert.alert(t('mobileAgent.clearTitle'), t('mobileAgent.clearHint'), [
    { text: t('mobileAgent.keepConversation'), style: 'cancel' },
    { text: t('mobileAgent.clear'), style: 'destructive', onPress: () => void controller?.clear() },
  ]);
  const send = () => {
    const submitted = draft;
    void controller?.send(submitted).then(accepted => { if (accepted) setDraft(current => current === submitted ? '' : current); });
  };
  const notice = state.notice ? <Text accessibilityLiveRegion="polite" style={styles.notice}>{t(`mobileAgent.notice.${state.notice}`)}</Text> : null;
  const closeSettings = () => { setApiKey(''); setShowSettings(false); };

  return <SafeAreaView edges={['top', 'bottom']} style={styles.safe} testID="mobileAgent.screen">
    {showSettings ? <>
      <ScreenHeader title={t('mobileAgent.settings')} onBack={closeSettings} />
      <ScrollView contentContainerStyle={styles.settings} keyboardShouldPersistTaps="handled">
        <Text style={styles.label}>{t('mobileAgent.baseUrl')}</Text>
        <TextInput accessibilityLabel={t('mobileAgent.baseUrl')} autoCapitalize="none" autoCorrect={false} keyboardType="url" maxLength={2048} editable={!state.busy} style={styles.field} value={baseUrl} onChangeText={setBaseUrl} />
        <Text style={styles.label}>{t('mobileAgent.model')}</Text>
        <TextInput accessibilityLabel={t('mobileAgent.model')} autoCapitalize="none" autoCorrect={false} maxLength={200} editable={!state.busy} style={styles.field} value={model} onChangeText={setModel} />
        <Text style={styles.label}>{t('mobileAgent.apiKey')}</Text>
        <TextInput accessibilityLabel={t('mobileAgent.apiKey')} autoCapitalize="none" autoCorrect={false} secureTextEntry maxLength={4096} editable={!state.busy} style={styles.field} value={apiKey} onChangeText={setApiKey} placeholder={state.hasApiKey ? '••••••••' : undefined} placeholderTextColor={colors.textPlaceholder} />
        <Text style={styles.helper}>{t('mobileAgent.keyHint')}</Text>
        <Text style={styles.helper}>{t('mobileAgent.privacyHint')}</Text>
        <MainWindowActionButton action={{ label: t('mobileAgent.save'), disabled: state.busy || !state.ready, onPress: () => void save() }} />
        {state.hasApiKey ? <MainWindowActionButton action={{ label: t('mobileAgent.removeKey'), tone: 'danger', disabled: state.busy || !state.ready, onPress: () => void controller?.removeKey() }} /> : null}
        <MainWindowActionButton action={{ label: t('mobileAgent.clear'), disabled: state.busy || !state.ready || !state.messages.length, onPress: clear }} />
        <MainWindowActionButton action={{ label: t('mobileAgent.remote'), disabled: state.busy, onPress: () => { stop(); router.replace('/devices'); } }} />
        {notice}
        {state.errorDetail ? <Text selectable style={styles.helper}>{state.errorDetail}</Text> : null}
      </ScrollView>
    </> : <>
      <ScreenHeader title={t('mobileAgent.title')} right={<Pressable accessibilityRole="button" accessibilityLabel={t('mobileAgent.openSettings')} disabled={state.busy} onPress={() => setShowSettings(true)} style={[styles.iconButton, state.busy && styles.disabled]}><Settings color={colors.ctaText} size={iconSize.lg} strokeWidth={iconStroke.regular} /></Pressable>} />
      <ScrollView ref={scrollRef} style={styles.messages} contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        {!state.messages.length ? <Text style={styles.empty}>{t('mobileAgent.empty')}</Text> : null}
        <Text style={styles.helper}>{t('mobileAgent.displayHint')}</Text>
        {state.messages.slice(-100).map((message, index) => <View key={`${state.messages.length}-${index}-${message.role}`} style={[styles.message, message.role === 'user' ? styles.user : message.role === 'tool' ? styles.tool : styles.assistant]}><Text style={styles.meta}>{t(`mobileAgent.role.${message.role}`)}</Text><Text selectable style={styles.messageText}>{textFor(message).slice(0, 12000)}</Text></View>)}
        {state.busy ? <Text accessibilityLiveRegion="polite" style={styles.helper}>{t('mobileAgent.running')}</Text> : null}
        {notice}
        {state.errorDetail ? <Text selectable style={styles.helper}>{state.errorDetail}</Text> : null}
        {!state.ready && state.notice === 'loadFailed' ? <MainWindowActionButton action={{ label: t('mobileAgent.reload'), onPress: () => void controller?.initialize() }} /> : null}
      </ScrollView>
      <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
        <View style={styles.composer}>
          <TextInput accessibilityLabel={t('mobileAgent.message')} placeholder={t('mobileAgent.messagePlaceholder')} placeholderTextColor={colors.textPlaceholder} multiline textAlignVertical="top" style={styles.input} value={draft} onChangeText={setDraft} editable={state.ready} maxLength={MAX_TEXT_BYTES} />
          <View style={styles.actions}>
            <Pressable accessibilityRole="button" accessibilityLabel={t(state.busy ? 'mobileAgent.cancel' : 'mobileAgent.send')} onPress={state.busy ? controller?.cancel : send} disabled={!state.busy && (!state.ready || !draft.trim())} style={[styles.iconButton, !state.busy && (!state.ready || !draft.trim()) && styles.disabled]}>{state.busy ? <Square color={colors.ctaText} size={iconSize.md} fill={colors.ctaText} strokeWidth={iconStroke.regular} /> : <Send color={colors.ctaText} size={iconSize.md} strokeWidth={iconStroke.regular} />}</Pressable>
          </View>
        </View>
      </KeyboardAvoidingView>
    </>}
    <Modal visible={approval !== null} animationType="slide" onRequestClose={() => approvalFinish.current?.(false)}>
      <SafeAreaView edges={['top', 'bottom']} style={styles.safe}>
        <ScreenHeader title={t(approval?.operation === 'write_file' ? 'mobileAgent.writeTitle' : 'mobileAgent.mkdirTitle')} onBack={() => approvalFinish.current?.(false)} />
        <ScrollView contentContainerStyle={styles.settings}>
          <Text style={styles.helper}>{t('mobileAgent.approvalHint')}</Text>
          <Text selectable style={styles.messageText}>{approval?.path}</Text>
          {approval?.text !== undefined ? <Text selectable style={styles.messageText}>{approval.text}</Text> : null}
        </ScrollView>
        <View style={styles.composer}>
          <MainWindowActionButton action={{ label: t('mobileAgent.denyWrite'), onPress: () => approvalFinish.current?.(false) }} />
          <MainWindowActionButton action={{ label: t(approval?.operation === 'write_file' ? 'mobileAgent.allowWrite' : 'mobileAgent.allowMkdir'), onPress: () => approvalFinish.current?.(true) }} />
          <MainWindowActionButton action={{ label: t('mobileAgent.cancel'), tone: 'danger', onPress: controller?.cancel }} />
        </View>
      </SafeAreaView>
    </Modal>
  </SafeAreaView>;
}
