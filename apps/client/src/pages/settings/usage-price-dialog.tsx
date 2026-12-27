/**
 * Modal dialog to add, edit, or remove a host-persisted custom model price (USD / 1M tokens).
 */
import type { CustomModelPrice } from "@yuki/client-contracts";
import { effect, signal, View, type JSX } from "nsh";

import { uiText } from "../../i18n";
import { useHost } from "../../services/host";
import {
  Callout,
  dialogWidth,
  FormField,
  Button,
  Field,
  Modal,
  row,
  SmoothScroll,
  space,
} from "../../ui";

export interface CustomPriceDraft {
  provider: string;
  model: string;
  existing?: CustomModelPrice;
}

function parseRate(raw: string): number | null {
  const trimmed = raw.trim();
  if (trimmed === "") {
    return 0;
  }
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return null;
  }
  return parsed;
}

function rateString(value: number | undefined): string {
  if (value === undefined || value === 0) {
    return "";
  }
  return String(value);
}

export function UsagePriceDialog(props: {
  draft: CustomPriceDraft | null;
  phone: boolean;
  onClose: () => void;
  onSaved: (saved: CustomModelPrice) => void;
  onRemoved: () => void;
}): JSX.Element {
  const host = useHost();
  const model = signal("");
  const provider = signal("");
  const inputRate = signal("");
  const outputRate = signal("");
  const cacheReadRate = signal("");
  const cacheWriteRate = signal("");
  const cacheWrite1hRate = signal("");
  const error = signal<string | undefined>();
  const busy = signal(false);

  effect(() => {
    const d = props.draft;
    if (d === null) {
      return;
    }
    model.set(d.existing?.model ?? d.model);
    provider.set(d.existing?.provider ?? d.provider);
    inputRate.set(rateString(d.existing?.input));
    outputRate.set(rateString(d.existing?.output));
    cacheReadRate.set(rateString(d.existing?.cacheRead));
    cacheWriteRate.set(rateString(d.existing?.cacheWrite));
    cacheWrite1hRate.set(rateString(d.existing?.cacheWrite1h));
    error.set(undefined);
    busy.set(false);
  });

  const onSave = async (): Promise<void> => {
    if (busy()) {
      return;
    }
    const cleanModel = model().trim();
    const input = parseRate(inputRate());
    const output = parseRate(outputRate());
    const cacheRead = parseRate(cacheReadRate());
    const cacheWrite = parseRate(cacheWriteRate());
    const cacheWrite1h = parseRate(cacheWrite1hRate());
    if (
      cleanModel === "" ||
      input === null ||
      output === null ||
      cacheRead === null ||
      cacheWrite === null ||
      cacheWrite1h === null
    ) {
      error.set(uiText("usagePriceInvalid"));
      return;
    }
    busy.set(true);
    error.set(undefined);
    try {
      const saved = await host.call<CustomModelPrice>(
        "usage",
        "setCustomPrice",
        {
          provider: provider().trim(),
          model: cleanModel,
          input,
          output,
          cacheRead,
          cacheWrite,
          cacheWrite1h,
        },
      );
      if (saved) {
        props.onSaved(saved);
      }
      props.onClose();
    } catch (err) {
      error.set(
        err instanceof Error ? err.message : uiText("usagePriceInvalid"),
      );
    } finally {
      busy.set(false);
    }
  };

  const onRemove = async (): Promise<void> => {
    const existing = props.draft?.existing;
    if (!existing || busy()) {
      return;
    }
    busy.set(true);
    error.set(undefined);
    try {
      await host.call("usage", "deleteCustomPrice", {
        provider: existing.provider,
        model: existing.model,
      });
      props.onRemoved();
      props.onClose();
    } catch (err) {
      error.set(err instanceof Error ? err.message : String(err));
    } finally {
      busy.set(false);
    }
  };

  return (
    <If when={props.draft}>
      {(current) => (
        <Modal
          title={uiText("usagePriceDialogTitle")}
          subtitle={uiText("usagePriceDialogHint")}
          width={dialogWidth.md}
          phone={props.phone}
          sheet={props.phone}
          modalFocus
          overPhoneNavigation
          dismissible={!busy()}
          onClose={props.onClose}
        >
          <SmoothScroll
            style={{ flexShrink: 1 }}
            contentStyle={{ padding: space[16], gap: space[12] }}
          >
            <If when={error()}>
              {(msg) => <Callout tone="danger" title={msg()} />}
            </If>
            <FormField label={uiText("usagePriceModelLabel")}>
              <Field
                label={uiText("usagePriceModelLabel")}
                value={model()}
                placeholder={uiText("usagePriceModelPlaceholder")}
                autoFocus={!props.phone && model() === ""}
                onChange={model.set}
                onSubmit={() => void onSave()}
              />
            </FormField>
            <FormField label={uiText("usagePriceProviderLabel")}>
              <Field
                label={uiText("usagePriceProviderLabel")}
                value={provider()}
                placeholder={uiText("usagePriceProviderPlaceholder")}
                onChange={provider.set}
                onSubmit={() => void onSave()}
              />
            </FormField>
            <View
              style={
                props.phone
                  ? { gap: space[12] }
                  : { ...row, gap: space[12], alignItems: "flex-start" }
              }
            >
              <FormField
                label={uiText("usagePriceInputLabel")}
                style={props.phone ? undefined : { flex: 1 }}
              >
                <Field
                  label={uiText("usagePriceInputLabel")}
                  value={inputRate()}
                  placeholder="0"
                  autoFocus={!props.phone && model() !== ""}
                  onChange={inputRate.set}
                  onSubmit={() => void onSave()}
                />
              </FormField>
              <FormField
                label={uiText("usagePriceOutputLabel")}
                style={props.phone ? undefined : { flex: 1 }}
              >
                <Field
                  label={uiText("usagePriceOutputLabel")}
                  value={outputRate()}
                  placeholder="0"
                  onChange={outputRate.set}
                  onSubmit={() => void onSave()}
                />
              </FormField>
            </View>
            <View
              style={
                props.phone
                  ? { gap: space[12] }
                  : { ...row, gap: space[12], alignItems: "flex-start" }
              }
            >
              <FormField
                label={uiText("usagePriceCacheReadLabel")}
                style={props.phone ? undefined : { flex: 1 }}
              >
                <Field
                  label={uiText("usagePriceCacheReadLabel")}
                  value={cacheReadRate()}
                  placeholder="0"
                  onChange={cacheReadRate.set}
                  onSubmit={() => void onSave()}
                />
              </FormField>
              <FormField
                label={uiText("usagePriceCacheWriteLabel")}
                style={props.phone ? undefined : { flex: 1 }}
              >
                <Field
                  label={uiText("usagePriceCacheWriteLabel")}
                  value={cacheWriteRate()}
                  placeholder="0"
                  onChange={cacheWriteRate.set}
                  onSubmit={() => void onSave()}
                />
              </FormField>
            </View>
            <FormField label={uiText("usagePriceCacheWrite1hLabel")}>
              <Field
                label={uiText("usagePriceCacheWrite1hLabel")}
                value={cacheWrite1hRate()}
                placeholder="0"
                onChange={cacheWrite1hRate.set}
                onSubmit={() => void onSave()}
              />
            </FormField>
            <View
              style={
                props.phone
                  ? { gap: space[8], paddingTop: space[8] }
                  : {
                      ...row,
                      justifyContent: "space-between",
                      alignItems: "center",
                      gap: space[8],
                      paddingTop: space[8],
                    }
              }
            >
              <If when={current().existing} else={<View />}>
                <Button
                  label={uiText("usageDeletePrice")}
                  tone="ghost"
                  disabled={busy()}
                  onPress={() => void onRemove()}
                />
              </If>
              <View
                style={
                  props.phone
                    ? { gap: space[8] }
                    : { ...row, gap: space[8], alignItems: "center" }
                }
              >
                <Button
                  label={uiText("cancel")}
                  tone="ghost"
                  exit
                  disabled={busy()}
                  onPress={props.onClose}
                />
                <Button
                  label={
                    busy()
                      ? uiText("usageSavingPrice")
                      : uiText("usageSavePrice")
                  }
                  tone="primary"
                  busy={busy()}
                  onPress={() => void onSave()}
                />
              </View>
            </View>
          </SmoothScroll>
        </Modal>
      )}
    </If>
  );
}
