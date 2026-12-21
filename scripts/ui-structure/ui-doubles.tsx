/**
 * Faithful test doubles for @getpaseo/plugin/client/ui — canonical-v3 G2 core.
 *
 * PROVENANCE / VERSION: SettingsCard below reproduces VERBATIM the host implementation
 * of Paseo v0.20.3 (packages/app/src/components/settings/index.tsx, quoted in COMMON-R6
 * §5.1): Children.toArray over DIRECT children, one wrapper View per child, rowBorder on
 * all but the first. Children.toArray flattens arrays but NOT Fragments or custom
 * components. If the host changes this semantics, re-verify against the installed host
 * web-ui bundle (R4 host-settings-card-evidence.txt method) and bump this header.
 * The G1 gate's exact host/SDK version alignment is the natural re-verification checkpoint.
 *
 * v3-r3 slot fidelity (R4-v3 B1; host bundle module 853/1565/1567, evidence
 * review/scratch-R4-v3/host-section-slots-evidence.txt + SettingsRow extraction):
 *  - SettingsSection/SettingsGroup.info → host SettingsInfoTip → TooltipContent → **Text**.
 *    The double wraps info in Text inside the section-info marker (NOT a plain View).
 *  - trailing → host HeadingTrailing View { height:0, justifyContent:"center", flexShrink:1 }.
 *  - Settings* row children → host renders them in the row's CONTROL slot
 *    (View style { flexShrink:1, maxWidth:"100%" }); the double wraps children in a
 *    row-control marker View. SettingsGroup is the host's deprecated alias of
 *    SettingsSection with identical slot semantics (host module 1565).
 *
 * Markers (data-spike) let structure-check.ts identify cards/slots/sections/heading slots
 * in the rendered host tree. Row doubles render opaque host nodes named after the
 * component, carrying their props (label/hint/error/testID...) for U3 and row counting.
 */
import {
  Children,
  createElement,
  forwardRef,
  isValidElement,
  useImperativeHandle,
  useState,
  type ReactNode,
} from "react";
import { View, Text } from "./rn-mock";
import { harness, toastApi } from "./harness-state";

export function SettingsCard({ children, testID }: { children?: ReactNode; testID?: string }) {
  return createElement(
    View,
    { testID, "data-spike": "SettingsCard" },
    Children.toArray(children).map((child, index) =>
      createElement(
        View,
        {
          key: isValidElement(child) ? child.key : index,
          "data-spike": "card-slot",
          style: index ? { borderTopWidth: 1 } : undefined,
        },
        child,
      ),
    ),
  );
}

export function SettingsSection({
  title,
  info,
  trailing,
  children,
  testID,
}: {
  title: string;
  info?: ReactNode;
  trailing?: ReactNode;
  children?: ReactNode;
  testID?: string;
}) {
  return createElement(
    View,
    { testID, "data-spike": "SettingsSection" },
    createElement(
      View,
      { "data-spike": "section-header" },
      createElement(
        View,
        { "data-spike": "section-title-row" },
        createElement(Text, null, title),
        // host: SettingsInfoTip → TooltipContent → Text(info). The tooltip trigger
        // (icon Pressable) is omitted; the structural fact is info lands INSIDE Text.
        info != null
          ? createElement(View, { "data-spike": "section-info" }, createElement(Text, { style: { maxWidth: 280 } }, info))
          : null,
      ),
      // host HeadingTrailing: View { height:0, justifyContent:"center", flexShrink:1 }
      trailing != null
        ? createElement(View, { "data-spike": "section-trailing", style: { height: 0, justifyContent: "center", flexShrink: 1 } }, trailing)
        : null,
    ),
    children,
  );
}

// Host SettingsGroup is the deprecated alias of SettingsSection with identical
// title/info/trailing slot semantics (host module 1565) — same double, same markers.
export const SettingsGroup = SettingsSection;

// Row doubles: opaque host nodes named after the host component. SettingsInput also
// exposes the SettingsInputHandle contract (focus/blur/getText/replaceText).
// v3-r3: children render inside a row-control marker View, mirroring the host's
// control slot (View { flexShrink:1, maxWidth:"100%" }, host module 853).
function makeRowDouble(name: string) {
  const Double = forwardRef<any, any>((props, ref) => {
    useImperativeHandle(
      ref,
      () => ({
        focus: () => harness.inputHandleCalls.push({ method: "focus", args: [] }),
        blur: () => harness.inputHandleCalls.push({ method: "blur", args: [] }),
        getText: () => "",
        replaceText: (text: string) => harness.inputHandleCalls.push({ method: "replaceText", args: [text] }),
      }),
      [],
    );
    const { children, ...rest } = props ?? {};
    return createElement(
      name,
      rest,
      children != null
        ? createElement(View, { "data-spike": "row-control", style: { flexShrink: 1, maxWidth: "100%" } }, children)
        : null,
    );
  });
  Double.displayName = name;
  return Double;
}

export const SettingsRow = makeRowDouble("SettingsRow");
export const SettingsSwitch = makeRowDouble("SettingsSwitch");
export const SettingsSelect = makeRowDouble("SettingsSelect");
export const SettingsAction = makeRowDouble("SettingsAction");

/**
 * Faithful UNCONTROLLED SettingsInput double (v0.5.3): the host input applies `initialValue`
 * only at MOUNT — later prop changes do not rewrite the displayed text; a key change remounts
 * and re-applies it. The double keeps that internal text state so scenario tests can assert
 * what the user actually sees (via the rendered `data-current-text` marker or ref.getText()),
 * not merely which initialValue prop was passed. All passed props still render unchanged, so
 * structural checks and existing prop assertions behave exactly as before.
 */
export const SettingsInput = forwardRef<any, any>((props, ref) => {
  const [text, setText] = useState<string>(props?.initialValue ?? "");
  useImperativeHandle(
    ref,
    () => ({
      focus: () => harness.inputHandleCalls.push({ method: "focus", args: [] }),
      blur: () => harness.inputHandleCalls.push({ method: "blur", args: [] }),
      getText: () => text,
      replaceText: (next: string) => {
        setText(next);
        harness.inputHandleCalls.push({ method: "replaceText", args: [next] });
      },
    }),
    [text],
  );
  const { children, onChangeText, ...rest } = props ?? {};
  return createElement(
    "SettingsInput",
    {
      ...rest,
      "data-current-text": text,
      onChangeText: (next: string) => {
        setText(next);
        onChangeText?.(next);
      },
    },
    children != null
      ? createElement(View, { "data-spike": "row-control", style: { flexShrink: 1, maxWidth: "100%" } }, children)
      : null,
  );
});
SettingsInput.displayName = "SettingsInput";

export const Icon = "Icon";
export const ProviderIcon = "ProviderIcon";
// Added by @getpaseo/plugin 0.21.3: renders a project's icon (opaque marker like the other icons).
export const ProjectIcon = "ProjectIcon";
export const Loading = "Loading";
export const Markdown = "Markdown";
export const ScrollView = "ScrollView";

/**
 * FlatList double (v3-r2): renders the data items through renderItem inside a host
 * 'FlatList' marker node. Virtualization/separators are not simulated; structural
 * checks see exactly the rows renderItem produces.
 */
export function FlatList(props: any) {
  const data = props?.data ?? [];
  const separators = { highlight: () => {}, unhighlight: () => {}, updateProps: () => {} };
  const items = typeof props?.renderItem === "function"
    ? data.map((item: any, index: number) => props.renderItem({ item, index, separators }))
    : null;
  return createElement("FlatList", props, items);
}
export const StreamedText = "StreamedText";
export const Shortcut = "Shortcut";
export const ExternalLink = "ExternalLink";
export const SidebarRow = "SidebarRow";
// Added by @getpaseo/plugin 0.22.2: sidebar footer icon action (opaque marker like SidebarRow/SidebarSeparator).
export const SidebarFooterIcon = "SidebarFooterIcon";
export const SidebarSeparator = "SidebarSeparator";
export const WorkspaceRowBadge = "WorkspaceRowBadge";
export const ComposerPill = "ComposerPill";
export const DocumentFrame = "DocumentFrame";
export const HtmlFrame = "HtmlFrame";
export const AgentChat = "AgentChat";
export const Toggle = "Toggle";
export const Select = "Select";
export const Action = "Action";
export const Combobox = "Combobox";

export const TextInput = forwardRef<any, any>((props, ref) => {
  useImperativeHandle(ref, () => ({ focus: () => {}, blur: () => {}, clear: () => {} }), []);
  return createElement("TextInput", props);
});
TextInput.displayName = "TextInput";

export async function copyText(text: string): Promise<void> {
  if (harness.copyTextImpl) return harness.copyTextImpl(text);
}

export function useToast() {
  return toastApi;
}

export const Modal = Object.assign(
  ({ open, children }: { open: boolean; children?: ReactNode }) =>
    open ? createElement("Modal", null, children) : null,
  { Content: ({ children }: { children?: ReactNode }) => createElement("ModalContent", null, children) },
);