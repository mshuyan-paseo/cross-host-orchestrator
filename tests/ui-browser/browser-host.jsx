/**
 * Faithful browser host doubles for the cross-host-orchestrator verify:ui gate
 * (dispatch 82-B1, R26 G4). Aliased by esbuild over `react-native`,
 * `@getpaseo/plugin`, `@getpaseo/plugin/client` and `@getpaseo/plugin/client/ui`
 * so the REAL settings screen renders into a real DOM with a real layout engine.
 *
 * PROVENANCE (Paseo 0.22.1 desktop web bundle, read-only probe 2026-12-20):
 *  - PageLayout (module 2033): container {flex:1, surface0}; ScrollView {flex:1},
 *    contentContainerStyle ONLY {paddingBottom} (no flexGrow); content View
 *    {padding:16, paddingTop:24, width:'100%', maxWidth:720, alignSelf:'center'}
 *    — auto height; the host owns scrolling.
 *  - SettingsCard (module 779): {surface1, borderRadius:8, borderWidth:1, border,
 *    overflow:hidden}; Children.toArray over DIRECT children, one wrapper View
 *    per child, rowBorder {borderTopWidth:1} on all but the first.
 *  - SettingsRow (modules 779/782/783): card-mode baseRow {row, center,
 *    space-between, paddingVertical:16, paddingHorizontal:16, minHeight:52
 *    (pointer)} + adaptiveRow {flexWrap:wrap, columnGap:12, rowGap:12}; lead
 *    {row, center, gap:12, flexGrow:999, flexShrink:1, minWidth:0,
 *    flexBasis:hinted?120:100}; labelColumn {flexGrow:1, flexShrink:1,
 *    minWidth:0}; title {foreground, 14}; hint {foregroundMuted, 12, marginTop:4};
 *    error {statusDanger, 12, marginTop:4, role=alert}; control slot
 *    {flexGrow:0, flexShrink:1, minWidth:0, maxWidth:'100%'}; SettingsInput uses
 *    controlLayout 'fill' {flexGrow:1, flexBasis:240} + FormTextInput
 *    {minHeight:32, paddingHorizontal:12, borderRadius:8, borderWidth:1, 14}.
 *  - SettingsAction = SettingsRow + Button outline {row, center, gap:8,
 *    borderRadius:9999, borderWidth:1, borderAccent, transparent, minHeight:32,
 *    paddingHorizontal:16, text 14/500, disabled opacity .5}; the host Pressable
 *    maps accessibilityState.disabled to aria-disabled.
 *  - SettingsSwitch = SettingsRow + RN Switch (pointer track 34x20, thumb 16);
 *    SettingsSelect = SettingsRow + DropdownTrigger (aria-label
 *    `${label}: ${selectedLabel}`) + DropdownMenuContent items.
 *  - Theme scale: spacing {1:4,2:8,3:12,4:16,6:24}, fontSize {sm:12,base:14},
 *    borderRadius {lg:8,xl:12,full:9999}, opacity {50:.5}; light colors
 *    surface0 #ffffff / surface1 #fafafa / surface2 #f4f4f5 / foreground #1a1a1e
 *    / foregroundMuted #71717a / accent #20744A / destructive #b04138.
 *  - RN Web numeric lineHeight is px (module 976) — the Text double converts.
 *
 * useSettings models the host settings-document contract: async loading → ready,
 * schema-validated values, monotonic string revisions, optimistic-concurrency
 * save(values, revision) → false on conflict, a visible `saving` window, reset
 * to schema defaults and reload. The screen's hydratedRevision remount keys and
 * saving-disabled controls therefore behave exactly as on the real host.
 */
import React, {
  Children, createContext, forwardRef, isValidElement, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore,
} from 'react';
import { createPortal } from 'react-dom';

export const lightTheme = {
  colors: {
    surface0: '#ffffff', surface1: '#fafafa', surface2: '#f4f4f5', surface3: '#e4e4e7',
    foreground: '#1a1a1e', foregroundMuted: '#71717a', border: '#e4e4e7',
    borderAccent: '#a1a1aa', accent: '#20744A', accentForeground: '#ffffff',
    statusDanger: '#b04138', statusSuccess: '#20744A', statusWarning: '#d4a44a',
  },
  fontSize: { sm: 12, base: 14, lg: 16, xl: 18 },
};
// R124: dark palette mirroring the host's ThemeContext surface/foreground scale so the real
// settings screen and the one-click DND card can be verified in both light and dark themes.
export const darkTheme = {
  colors: {
    surface0: '#0b0b0e', surface1: '#131318', surface2: '#1b1b22', surface3: '#2a2a33',
    foreground: '#f4f4f5', foregroundMuted: '#a1a1aa', border: '#27272a',
    borderAccent: '#52525b', accent: '#34d399', accentForeground: '#052e16',
    statusDanger: '#f87171', statusSuccess: '#34d399', statusWarning: '#fbbf24',
  },
  fontSize: { sm: 12, base: 14, lg: 16, xl: 18 },
};
export const ThemeContext = createContext(lightTheme);
export const CompactContext = createContext(false);

const DROP_PROPS = new Set([
  'shadowColor', 'shadowOffset', 'shadowOpacity', 'shadowRadius', 'elevation',
  'includeFontPadding', 'textAlignVertical', 'resizeMode', 'objectFit',
  'placeholderTextColor', 'selectionColor', 'underlineColorAndroid',
]);
const EXPAND = {
  paddingHorizontal: ['paddingLeft', 'paddingRight'],
  paddingVertical: ['paddingTop', 'paddingBottom'],
  marginHorizontal: ['marginLeft', 'marginRight'],
  marginVertical: ['marginTop', 'marginBottom'],
};
export function flat(style) {
  if (Array.isArray(style)) return Object.assign({}, ...style.map(flat));
  if (typeof style === 'function') return flat(style({ pressed: false, hovered: false, focused: false }));
  return style && typeof style === 'object' ? style : {};
}
export function toCss(style) {
  const src = flat(style);
  const out = {};
  for (const [key, value] of Object.entries(src)) {
    if (value == null || DROP_PROPS.has(key)) continue;
    if (key === 'fontVariant' && Array.isArray(value)) { out.fontVariantNumeric = value.join(' '); continue; }
    if (EXPAND[key]) { for (const k of EXPAND[key]) out[k] = value; continue; }
    if (key === 'lineHeight' && typeof value === 'number') { out.lineHeight = `${value}px`; continue; }
    if (key === 'fontWeight' && typeof value === 'number') { out.fontWeight = String(value); continue; }
    // R164: RN transform arrays (used by the pure-View ring arcs) become a real CSS transform.
    if (key === 'transform' && Array.isArray(value)) {
      out.transform = value.map((operation) => {
        if (!operation || typeof operation !== 'object') return '';
        if (operation.rotate !== undefined) return `rotate(${operation.rotate})`;
        if (operation.scale !== undefined) return `scale(${operation.scale})`;
        if (operation.scaleX !== undefined) return `scaleX(${operation.scaleX})`;
        if (operation.scaleY !== undefined) return `scaleY(${operation.scaleY})`;
        if (operation.translateX !== undefined) return `translateX(${typeof operation.translateX === 'number' ? `${operation.translateX}px` : operation.translateX})`;
        if (operation.translateY !== undefined) return `translateY(${typeof operation.translateY === 'number' ? `${operation.translateY}px` : operation.translateY})`;
        if (operation.skewX !== undefined) return `skewX(${operation.skewX})`;
        if (operation.skewY !== undefined) return `skewY(${operation.skewY})`;
        return '';
      }).filter(Boolean).join(' ') || undefined;
      continue;
    }
    out[key] = value;
  }
  return out;
}
function domExtras(rest) {
  const out = {};
  for (const [key, value] of Object.entries(rest)) {
    if (key.startsWith('data-') || key.startsWith('aria-') || key === 'id' || key === 'title') out[key] = value;
  }
  return out;
}

const VIEW_BASE = {
  alignItems: 'stretch', borderColor: 'black', borderStyle: 'solid', borderWidth: 0, boxSizing: 'border-box',
  display: 'flex', flexBasis: 'auto', flexDirection: 'column', flexShrink: 0,
  margin: 0, minHeight: 0, minWidth: 0, padding: 0, position: 'relative', zIndex: 0,
};
// R144 r2 M-01: faithful React Native Web onLayout (initial + ResizeObserver geometry callbacks)
// so the real plugin component's measured-width adaptive layout runs in verify:ui.
function useDomLayout(onLayout, forwardedRef) {
  const nodeRef = useRef(null);
  const layoutRef = useRef(onLayout);
  layoutRef.current = onLayout;
  useEffect(() => {
    const node = nodeRef.current;
    if (!node || typeof layoutRef.current !== 'function') return undefined;
    let lastWidth = -1;
    let lastHeight = -1;
    const fire = () => {
      const rect = node.getBoundingClientRect();
      if (rect.width <= 0 && rect.height <= 0) return;
      if (Math.abs(rect.width - lastWidth) < 0.1 && Math.abs(rect.height - lastHeight) < 0.1) return;
      lastWidth = rect.width;
      lastHeight = rect.height;
      layoutRef.current?.({ nativeEvent: { layout: { x: rect.left, y: rect.top, width: rect.width, height: rect.height } } });
    };
    fire();
    let observer = null;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(fire);
      observer.observe(node);
    } else {
      window.addEventListener('resize', fire);
    }
    return () => {
      if (observer) observer.disconnect();
      else window.removeEventListener('resize', fire);
    };
  }, []);
  return (node) => {
    nodeRef.current = node;
    if (typeof forwardedRef === 'function') forwardedRef(node);
    else if (forwardedRef && typeof forwardedRef === 'object') forwardedRef.current = node;
  };
}
export const View = forwardRef(function View({ children, style, testID, accessibilityLabel, accessibilityRole, accessibilityState, ...rest }, ref) {
  const onLayout = rest.onLayout;
  const assignRef = useDomLayout(onLayout, ref);
  return (
    <div ref={assignRef} data-testid={testID} aria-label={accessibilityLabel} role={accessibilityRole}
      aria-disabled={accessibilityState?.disabled || undefined}
      style={{ ...VIEW_BASE, ...toCss(style) }} {...domExtras(rest)}>{children}</div>
  );
});
export function Text({ children, style, numberOfLines, accessibilityRole, accessibilityLabel, testID, ...rest }) {
  const clamp = numberOfLines ? {
    display: '-webkit-box', WebkitLineClamp: numberOfLines, WebkitBoxOrient: 'vertical', overflow: 'hidden',
  } : {};
  return (
    <span data-testid={testID} role={accessibilityRole} aria-label={accessibilityLabel}
      style={{ boxSizing: 'border-box', margin: 0, padding: 0, whiteSpace: 'pre-wrap', overflowWrap: 'break-word', ...clamp, ...toCss(style) }} {...domExtras(rest)}>{children}</span>
  );
}
export function Pressable({ children, style, onPress, onHoverIn, onHoverOut, disabled, accessibilityLabel, accessibilityRole, accessibilityState, testID, hitSlop, ...rest }) {
  const state = accessibilityState ?? {};
  const isDisabled = Boolean(disabled || state.disabled);
  const assignRef = useDomLayout(rest.onLayout, null);
  // R148-r3 S-02: real react-native-web@0.21.2 Pressable does NOT synthesize
  // aria-expanded / aria-selected (or aria-pressed) from accessibilityState. The old test
  // double fabricated those DOM attributes here and masked the production bug. This double
  // now passes only real explicit aria-* props through domExtras(rest), exactly like RNW;
  // accessibilityState stays a React Native accessibility hint for native hosts only.
  return (
    <div ref={assignRef} role={accessibilityRole ?? 'button'} aria-label={accessibilityLabel} data-testid={testID}
      aria-disabled={isDisabled || undefined}
      aria-checked={accessibilityRole === 'checkbox' || accessibilityRole === 'radio' || accessibilityRole === 'switch' ? Boolean(state.checked) : undefined}
      data-hitslop={hitSlop ? JSON.stringify(hitSlop) : undefined}
      onClick={isDisabled ? undefined : onPress}
      onMouseEnter={isDisabled ? undefined : onHoverIn}
      onMouseLeave={isDisabled ? undefined : onHoverOut}
      style={{ ...VIEW_BASE, cursor: isDisabled ? 'default' : 'pointer', ...toCss(style) }} {...domExtras(rest)}>{children}</div>
  );
}
export function ScrollView({ children, style, contentContainerStyle, testID, ...rest }) {
  return (
    <div data-scrollview="true" data-testid={testID}
      style={{ boxSizing: 'border-box', display: 'flex', flexDirection: 'column', flexGrow: 1, flexShrink: 1, overflowY: 'auto', position: 'relative', ...toCss(style) }} {...domExtras(rest)}>
      <div data-scrollview-content="true" style={{ display: 'flex', flexDirection: 'column', ...toCss(contentContainerStyle) }}>{children}</div>
    </div>
  );
}
export const Platform = { OS: 'web', Version: 'test' };

// R164: native Modal + live window dimensions used by the mobile resource bar/drawer.
export function Modal({ visible = true, children, testID, accessibilityLabel }) {
  if (visible === false) return null;
  const content = (
    <div data-modal="true" data-testid={testID} aria-label={accessibilityLabel} style={{ position: 'fixed', inset: 0, zIndex: 1000, display: 'flex' }}>
      {children}
    </div>
  );
  if (typeof document === 'undefined' || !document.body) return content;
  return createPortal(content, document.body);
}
export function useWindowDimensions() {
  const read = () => ({
    width: typeof window !== 'undefined' ? window.innerWidth : 1280,
    height: typeof window !== 'undefined' ? window.innerHeight : 800,
    scale: 1,
    fontScale: 1,
  });
  const [dimensions, setDimensions] = useState(read);
  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const update = () => setDimensions((previous) => {
      const next = read();
      return previous.width === next.width && previous.height === next.height ? previous : next;
    });
    update();
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, []);
  return dimensions;
}

const r144AppStateListeners = new Set();
export const AppState = {
  currentState: 'active',
  addEventListener(type, handler) {
    if (type === 'change') r144AppStateListeners.add(handler);
    return { remove() { r144AppStateListeners.delete(handler); } };
  },
  __setState(next) {
    AppState.currentState = next;
    for (const listener of [...r144AppStateListeners]) listener(next);
  },
};

// R144: live configured-host directory double for useHosts().
let r144HostSummaries = [];
const r144HostPollListeners = new Set();
export const hostDirectoryStore = {
  set(next) {
    r144HostSummaries = Array.isArray(next) ? next.map((host) => ({ ...host })) : [];
    for (const listener of [...r144HostPollListeners]) listener();
  },
  get() { return r144HostSummaries; },
  subscribe(listener) { r144HostPollListeners.add(listener); return () => r144HostPollListeners.delete(listener); },
};
export function useHosts() {
  return useSyncExternalStore(hostDirectoryStore.subscribe, hostDirectoryStore.get, hostDirectoryStore.get);
}
export function getPaseoClient(serverId) {
  throw new Error(`No browser test PaseoApi client registered for ${serverId}`);
}

export const defineRpc = (contract) => contract;
export const defineSettings = (definition) => definition;
export const defineSubscription = (contract) => contract;

// ---------------------------------------------------------------------------
// host Settings* doubles (0.22.1 geometry provenance above)
// ---------------------------------------------------------------------------
export function SettingsCard({ children, testID }) {
  const theme = useContext(ThemeContext);
  return (
    <View testID={testID} data-settings-card="true" style={{
      backgroundColor: theme.colors.surface1, borderRadius: 8, borderWidth: 1,
      borderColor: theme.colors.border, overflow: 'hidden',
    }}>
      {Children.toArray(children).map((child, index) => (
        <View key={isValidElement(child) ? child.key : index} data-card-slot="true"
          style={index ? { borderTopWidth: 1, borderTopColor: theme.colors.border } : undefined}>{child}</View>
      ))}
    </View>
  );
}
export function SettingsSection({ title, info, trailing, children, testID }) {
  const theme = useContext(ThemeContext);
  return (
    <View testID={testID} data-settings-section="true" style={{ marginBottom: 24 }}>
      <View style={{ alignItems: 'center', flexDirection: 'row', justifyContent: 'space-between', marginBottom: 12, marginLeft: 4 }}>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>{title}</Text>
        {info != null ? <Text data-section-info="true" style={{ color: theme.colors.foregroundMuted, fontSize: 12, maxWidth: 280 }}>{info}</Text> : null}
        {trailing != null ? <View style={{ height: 0, justifyContent: 'center', flexShrink: 1 }}>{trailing}</View> : null}
      </View>
      {children}
    </View>
  );
}
export const SettingsGroup = SettingsSection;

export function SettingsRow({ label, hint, error, children, testID, leading, controlLayout, errorTestID }) {
  const theme = useContext(ThemeContext);
  const compact = useContext(CompactContext);
  const hinted = Boolean(hint || error);
  return (
    <View testID={testID} data-row-label={label} style={{
      flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
      paddingVertical: 16, paddingHorizontal: 16, minHeight: compact ? 58 : 52,
      flexWrap: 'wrap', columnGap: 12, rowGap: 12,
    }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12, flexGrow: 999, flexShrink: 1, minWidth: 0, flexBasis: hinted ? 120 : 100 }}>
        {leading ? <View style={{ flexShrink: 0, alignItems: 'center', justifyContent: 'center' }}>{leading}</View> : null}
        <View style={{ flexGrow: 1, flexShrink: 1, minWidth: 0 }}>
          {label ? <Text style={{ color: theme.colors.foreground, fontSize: 14 }}>{label}</Text> : null}
          {hint ? <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, marginTop: 4 }}>{hint}</Text> : null}
          {error ? <Text accessibilityRole="alert" testID={errorTestID} style={{ color: theme.colors.statusDanger, fontSize: 12, marginTop: 4 }}>{error}</Text> : null}
        </View>
      </View>
      {children ? (
        <View style={controlLayout === 'fill'
          ? { flexGrow: 1, flexShrink: 1, flexBasis: 240, minWidth: 0, maxWidth: '100%' }
          : { flexGrow: 0, flexShrink: 1, minWidth: 0, maxWidth: '100%' }}>{children}</View>
      ) : null}
    </View>
  );
}
function HostButton({ children, onPress, disabled }) {
  const theme = useContext(ThemeContext);
  const compact = useContext(CompactContext);
  return (
    <Pressable accessibilityRole="button" accessibilityState={{ disabled: Boolean(disabled) }}
      disabled={disabled} onPress={onPress} style={{
        flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8,
        borderRadius: 9999, borderWidth: 1, borderColor: theme.colors.borderAccent,
        backgroundColor: 'transparent', minHeight: 32, paddingHorizontal: compact ? 24 : 16,
        opacity: disabled ? 0.5 : 1,
      }}>
      <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: '500' }}>{children}</Text>
    </Pressable>
  );
}
export function SettingsAction({ actionLabel, onPress, disabled, ...row }) {
  return <SettingsRow {...row}><HostButton onPress={onPress} disabled={disabled}>{actionLabel}</HostButton></SettingsRow>;
}
export function SettingsSwitch({ value, onValueChange, disabled, ...row }) {
  const theme = useContext(ThemeContext);
  return (
    <SettingsRow {...row}>
      <Pressable accessibilityRole="switch" accessibilityLabel={row.label}
        accessibilityState={{ checked: Boolean(value), disabled: Boolean(disabled) }}
        disabled={disabled} onPress={() => onValueChange(!value)} style={{
          width: 34, height: 20, borderRadius: 9999, flexShrink: 0,
          backgroundColor: value ? theme.colors.accent : theme.colors.surface3,
          alignItems: value ? 'flex-end' : 'flex-start', justifyContent: 'center',
          opacity: disabled ? 0.5 : 1, padding: 2,
        }}>
        <View style={{ width: 16, height: 16, borderRadius: 9999, backgroundColor: '#ffffff' }} />
      </Pressable>
    </SettingsRow>
  );
}
export function SettingsSelect({ value, options, onValueChange, disabled, ...row }) {
  const theme = useContext(ThemeContext);
  const [open, setOpen] = useState(false);
  const selectedLabel = options.find((option) => option.value === value)?.label ?? value;
  return (
    <SettingsRow {...row}>
      <View style={{ alignItems: 'flex-end' }}>
        <Pressable accessibilityRole="button" accessibilityLabel={`${row.label}: ${selectedLabel}`}
          accessibilityState={{ disabled: Boolean(disabled), expanded: open }} disabled={disabled}
          onPress={() => setOpen((old) => !old)} style={{
            flexDirection: 'row', alignItems: 'center', gap: 6, minHeight: 32,
            paddingHorizontal: 12, borderRadius: 9999, borderWidth: 1,
            borderColor: theme.colors.borderAccent, opacity: disabled ? 0.5 : 1,
          }}>
          <Text numberOfLines={1} style={{ color: theme.colors.foreground, fontSize: 14 }}>{selectedLabel}</Text>
        </Pressable>
        {open && !disabled ? (
          <View style={{ borderWidth: 1, borderColor: theme.colors.border, backgroundColor: theme.colors.surface0, borderRadius: 8, marginTop: 4 }}>
            {options.map((option) => (
              <Pressable key={option.value} accessibilityRole="menuitem" accessibilityLabel={option.label}
                onPress={() => { setOpen(false); onValueChange(option.value); }} style={{
                  paddingHorizontal: 12, paddingVertical: 8,
                  backgroundColor: option.value === value ? theme.colors.surface2 : 'transparent',
                }}>
                <Text style={{ color: theme.colors.foreground, fontSize: 14 }}>{option.label}</Text>
              </Pressable>
            ))}
          </View>
        ) : null}
      </View>
    </SettingsRow>
  );
}
export const SettingsInput = forwardRef(function SettingsInput({ initialValue, onChangeText, placeholder, disabled, secureTextEntry, ...row }, ref) {
  const theme = useContext(ThemeContext);
  React.useImperativeHandle(ref, () => ({ focus() {}, blur() {}, getText: () => '', replaceText() {} }), []);
  return (
    <SettingsRow {...row} controlLayout="fill">
      <input type={secureTextEntry ? 'password' : 'text'} aria-label={row.label} data-settings-input={row.label}
        defaultValue={initialValue ?? ''} placeholder={placeholder} disabled={Boolean(disabled)}
        onChange={(event) => onChangeText(event.target.value)}
        style={{
          boxSizing: 'border-box', width: '100%', minHeight: 32, paddingHorizontal: 12,
          borderRadius: 8, borderWidth: 1, borderColor: row.error ? theme.colors.statusDanger : theme.colors.border,
          backgroundColor: theme.colors.surface0, color: theme.colors.foreground, fontSize: 14,
          opacity: disabled ? 0.5 : 1, font: 'inherit',
        }} />
    </SettingsRow>
  );
});
export function Icon({ name, size = 16, color }) {
  if (name === 'X') {
    return (
      <span data-icon="X" style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: size, height: size, flexShrink: 0, color: color ?? 'currentColor' }}>
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" />
        </svg>
      </span>
    );
  }
  if (name === 'Pause' || name === 'Play') {
    // R164: faithful monochrome line icon doubles (Lucide geometry) so visual screenshots show
    // real pause bars / play triangle rather than an empty placeholder square.
    return (
      <span data-icon={name} style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: size, height: size, flexShrink: 0, color: color ?? 'currentColor' }}>
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          {name === 'Pause'
            ? <><rect x="13" y="4" width="4" height="16" rx="1" /><rect x="7" y="4" width="4" height="16" rx="1" /></>
            : <polygon points="6 3 20 12 6 21 6 3" />}
        </svg>
      </span>
    );
  }
  if (name === 'RefreshCw' || name === 'Settings') {
    return (
      <span data-icon={name} style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: size, height: size, flexShrink: 0, color: color ?? 'currentColor' }}>
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          {name === 'RefreshCw'
            ? <><path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8" /><path d="M21 3v5h-5" /><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16" /><path d="M8 16H3v5" /></>
            : <><path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z" /><circle cx="12" cy="12" r="3" /></>}
        </svg>
      </span>
    );
  }
  return <span data-icon={name} style={{ display: 'inline-block', width: size, height: size, flexShrink: 0, boxSizing: 'border-box', border: `1px solid ${color ?? 'currentColor'}`, borderRadius: 2 }} />;
}
const toastApi = {
  show(message, options) { window.__toastShows.push({ message, variant: options?.variant ?? 'default' }); },
  error(message) { window.__toastErrors.push(message); },
};
export function useToast() { return toastApi; }
export async function copyText(text) { window.__copied = text; }

// ---------------------------------------------------------------------------
// PageLayout shell — faithful 0.22.1 settings-detail container (module 2033)
// ---------------------------------------------------------------------------
export function PageLayout({ title, testID, children, width = 'default' }) {
  const theme = useContext(ThemeContext);
  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
      <View data-page-header="true" style={{ height: 48, flexShrink: 0, justifyContent: 'center', paddingHorizontal: 16, borderBottomWidth: 1, borderBottomColor: theme.colors.border }}>
        <Text style={{ color: theme.colors.foreground, fontSize: 16, fontWeight: '500' }}>{title}</Text>
      </View>
      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingBottom: 0 }} testID={testID}>
        <View style={{ padding: 16, paddingTop: 24, width: '100%', maxWidth: width === 'wide' ? 1080 : 720, alignSelf: 'center' }}>
          {children}
        </View>
      </ScrollView>
    </View>
  );
}

// ---------------------------------------------------------------------------
// useSettings — faithful host settings-document store
// ---------------------------------------------------------------------------
const settingsStores = new Map();
const SAVE_DELAY_MS = 150;
function storeFor(def) {
  let store = settingsStores.get(def.id);
  if (store) return store;
  const listeners = new Set();
  let resetResult = true;
  let snapshot = { status: 'loading', values: null, revision: '0', saving: false, saveError: null };
  const emit = () => { for (const listener of [...listeners]) listener(); };
  store = {
    def,
    getSnapshot: () => snapshot,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    current: () => snapshot,
    async save(values, expectedRevision) {
      snapshot = { ...snapshot, saving: true }; emit();
      await new Promise((resolve) => setTimeout(resolve, SAVE_DELAY_MS));
      if (expectedRevision !== snapshot.revision) {
        snapshot = { ...snapshot, saving: false }; emit();
        return false;
      }
      const parsed = def.schema.safeParse(values);
      if (!parsed.success) {
        snapshot = { ...snapshot, saving: false, saveError: '设置校验失败，请检查输入。' }; emit();
        return false;
      }
      snapshot = {
        status: 'ready', values: parsed.data,
        revision: String(Number(snapshot.revision) + 1), saving: false, saveError: null,
      };
      emit();
      return true;
    },
    async reset() {
      if (!resetResult) return false;
      snapshot = {
        status: 'ready', values: def.schema.parse({}),
        revision: String(Number(snapshot.revision) + 1), saving: false, saveError: null,
      };
      emit();
      return true;
    },
    setResetResult(ok) { resetResult = Boolean(ok); },
    async reload() { emit(); },
  };
  settingsStores.set(def.id, store);
  // The host reads the persisted document asynchronously after mount.
  setTimeout(() => {
    snapshot = { status: 'ready', values: def.schema.parse({}), revision: '1', saving: false, saveError: null };
    emit();
  }, 0);
  return store;
}
export function useSettings(def) {
  const store = storeFor(def);
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot);
  return useMemo(() => ({
    status: snapshot.status,
    values: snapshot.values,
    revision: snapshot.revision,
    saving: snapshot.saving,
    saveError: snapshot.saveError,
    save: (values, revision) => store.save(values, revision),
    reset: () => store.reset(),
    reload: () => store.reload(),
  }), [snapshot, store]);
}

// ---------------------------------------------------------------------------
// fixture controls
// ---------------------------------------------------------------------------
export const controls = window.fixture = {
  stores: settingsStores,
  saveDelayMs: SAVE_DELAY_MS,
  persisted() {
    const store = settingsStores.get('config');
    return store ? store.current() : null;
  },
  setResetResult(ok) {
    const store = settingsStores.get('config');
    if (store) store.setResetResult(ok);
  },
  reset() {
    settingsStores.clear();
    window.__toastShows.length = 0;
    window.__toastErrors.length = 0;
    window.__copied = null;
  },
};
window.__toastShows = [];
window.__toastErrors = [];
window.__copied = null;
