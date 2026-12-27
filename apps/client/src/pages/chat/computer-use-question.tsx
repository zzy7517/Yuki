import type {
  ComputerUseAsk,
  ComputerUseDecision,
  InteractionView,
} from "@yuki/client-contracts";
import { effect, type JSX, signal, View } from "nsh";
import {
  Button,
  colors,
  Field,
  grow,
  Label,
  row,
  Screen as useScreen,
  SmoothScroll,
  textFaces,
  textStyle,
} from "../../components";
import { control, space, weight } from "../../components/tokens";
import { uiText } from "../../i18n";
import {
  canLoosenComputerUse,
  computerUseActionWord,
  computerUseAskTitle,
  computerUseDecisions,
} from "../../services/computer-use";
import { useHost } from "../../services/host";
import { Descriptions, ProofCode, Selectable } from "../../ui";
import { bindCardKeys, CardKeys as useCardKeys } from "./card-keys";
import {
  answerWidth,
  Choice,
  createInboxAnswer,
  QuestionFrame,
} from "./question-card";

/** The two answers that carry the code; the card keeps which is being typed for. */
type AllowChoice = Extract<ComputerUseDecision, "allow_once" | "allow_always">;

/** A question that is the host's request that a person let the agent operate an app. */
export interface ComputerUseRequest {
  ask: ComputerUseAsk;
}

/** The question's request, where it is one: `computerUse` and the contract's three answers (`COMPUTER_USE_DECISIONS`) as its options. */
export function computerUseRequest(
  item: InteractionView,
): ComputerUseRequest | undefined {
  const ask = item.computerUse;
  return ask !== undefined && computerUseDecisions(item) !== undefined
    ? { ask }
    : undefined;
}

interface Props {
  item: InteractionView;
  request: ComputerUseRequest;
  sheet?: boolean;
  docked?: boolean;
  keys?: boolean;
  /** Drawn inside something that is already a panel or a drawer: no card of its own. */
  inline?: boolean;
  onDone?: () => void;
}

/** The facts of the request, as the card lists them under its title. */
function facts(ask: ComputerUseAsk): { label: string; value: string }[] {
  const signed =
    ask.signer === undefined
      ? []
      : [{ label: uiText("computerUseAskSigner"), value: ask.signer }];
  return [
    { label: uiText("computerUseAskApp"), value: ask.appName },
    { label: uiText("computerUseAskBundle"), value: ask.bundleId },
    ...signed,
    {
      label: uiText("computerUseAskAction"),
      value: computerUseActionWord(ask.tool),
    },
  ];
}

/** The words of "allow this turn" or "always allow", whichever is being typed for. */
function allowWord(choice: AllowChoice): string {
  return uiText(
    choice === "allow_once" ? "computerUseAllowOnce" : "computerUseAllowAlways",
  );
}

/**
 * A question that is really the host asking a person to let the agent operate an app
 * (`computerUse`, `ComputerUseAsk`): who asks, for which app, signed by whom, to do what, and
 * the four digits a person reads here and types to allow. "Allow this turn" and "Always allow"
 * loosen a rule and carry that code; "Don't allow" tightens and needs none. The three answers
 * are worded here and sent as the contract's codes (`COMPUTER_USE_DECISIONS`). Where the screen
 * may be the agent's own (the web build) or a phone's, only refusing is offered, and the card
 * says where to allow. A card in the transcript, a sheet on a phone, or bare inside a drawer.
 */
export function ComputerUseQuestion(props: Props): JSX.Element {
  const host = useHost();
  const c = colors();
  const type = textFaces();
  const layout = useScreen();
  const ask = (): ComputerUseAsk => props.request.ask;
  const answerable = (): boolean => host.can("inbox.answer");
  const mayAllow = (): boolean =>
    answerable() &&
    canLoosenComputerUse(props.sheet === true ? "phone" : layout());
  const {
    busy,
    key: busyKey,
    unavailable,
    answer,
  } = createInboxAnswer(() => props.item);
  /** Which way of allowing is being typed for; none while the three answers stand. */
  const picked = signal<AllowChoice | undefined>();
  const proof = signal("");
  const wrong = signal("");
  const locked = (): boolean => unavailable() || busy();

  async function allow(choice: AllowChoice): Promise<void> {
    if (locked() || !mayAllow()) {
      return;
    }
    const typed = proof().trim();
    if (typed === "") {
      return;
    }
    // The card shows the code that counts: one that differs from it never reaches the host.
    if (typed !== ask().proofCode) {
      wrong.set(uiText("computerUseProofCardWrong"));
      proof.set("");
      return;
    }
    // The host settles an answer by its code; the proof goes beside it.
    const ok = await answer(
      {
        kind: "selection",
        selections: [choice],
        proof: typed,
      },
      `allow:${choice}`,
    );
    if (ok) {
      props.onDone?.();
    }
  }
  async function refuse(): Promise<void> {
    if (locked()) {
      return;
    }
    const ok = await answer(
      { kind: "selection", selections: ["refuse"] },
      "refuse",
    );
    if (ok) {
      props.onDone?.();
    }
  }
  function stepBack(): void {
    if (busy()) {
      return;
    }
    picked.set(undefined);
    proof.set("");
    wrong.set("");
  }

  const body = (): JSX.Element => (
    <View style={{ gap: space[8] }}>
      <Selectable>
        <Label weight={weight.medium}>
          {computerUseAskTitle(
            ask(),
            host.agentDisplay(props.item.agentId)?.name,
          )}
        </Label>
      </Selectable>
      <Descriptions
        layout={props.sheet === true ? "vertical" : "horizontal"}
        items={facts(ask())}
      />
      {/* The code is for allowing: shown where that may be done, and elsewhere a word on
          where. */}
      <If when={mayAllow()}>
        <View style={{ ...row, gap: space[12] }}>
          <Label variant="small" tone="muted">
            {uiText("computerUseProofCode")}
          </Label>
          <ProofCode code={ask().proofCode} />
        </View>
      </If>
      <If when={answerable() && !mayAllow()}>
        <Label variant="small" tone="muted">
          {uiText("computerUseAllowOnDesktop")}
        </Label>
      </If>
    </View>
  );

  /** The conversation's one card that takes the window's keys, when this is it. */
  const conversationKeys = useCardKeys();
  /** Whether this card takes the window's keys (`docs/DESIGN.md` §12): said so, or the
      conversation's one card that does. */
  const keyed = (): boolean =>
    props.keys ?? conversationKeys({ kind: "question", id: props.item.id });
  // A digit picks an answer, Enter allows the one being typed for, Esc steps back out of typing
  // it. Esc never refuses on its own.
  effect((): (() => void) | undefined =>
    keyed()
      ? bindCardKeys({
          enabled: () => !locked(),
          enter: (): void => {
            const choice = picked();
            if (choice !== undefined) {
              void allow(choice);
            }
          },
          escape: (): void => {
            stepBack();
          },
          digit: (digit): void => {
            if (!mayAllow()) {
              return;
            }
            if (digit === 1) {
              picked.set("allow_once");
            } else if (digit === 2) {
              picked.set("allow_always");
            } else if (digit === 3) {
              void refuse();
            }
          },
        })
      : undefined,
  );

  const actions = (): JSX.Element => (
    <>
      <If when={!mayAllow()}>
        <Choice
          label={uiText("computerUseRefuse")}
          disabled={locked()}
          busy={busyKey() === "refuse"}
          onPress={(): void => {
            void refuse();
          }}
        />
      </If>
      <If when={mayAllow() && picked() === undefined}>
        <>
          <Choice
            label={uiText("computerUseAllowOnce")}
            disabled={locked()}
            onPress={(): void => {
              picked.set("allow_once");
            }}
          />
          <Choice
            label={uiText("computerUseAllowAlways")}
            disabled={locked()}
            onPress={(): void => {
              picked.set("allow_always");
            }}
          />
          <Choice
            label={uiText("computerUseRefuse")}
            quiet
            disabled={locked()}
            busy={busyKey() === "refuse"}
            onPress={(): void => {
              void refuse();
            }}
          />
        </>
      </If>
      <If when={mayAllow() ? picked() : undefined}>
        {(choice) => (
          <>
            <Field
              label={uiText("computerUseProofCode")}
              placeholder={uiText("computerUseProofPlaceholder")}
              value={proof()}
              invalid={wrong() !== ""}
              onChange={(text) => {
                proof.set(text);
                wrong.set("");
              }}
              onSubmit={(): void => {
                void allow(choice());
              }}
              style={{
                width: answerWidth,
                maxWidth: "100%",
                height: control.md,
                ...textStyle(type("small")),
              }}
            />
            <Choice
              label={allowWord(choice())}
              disabled={locked() || proof().trim() === ""}
              busy={busyKey() === `allow:${choice()}`}
              onPress={(): void => {
                void allow(choice());
              }}
            />
            <Choice
              label={uiText("cancel")}
              quiet
              disabled={busy()}
              onPress={stepBack}
            />
            <If when={wrong()}>
              {(message) => (
                <Label variant="small" tone="red" style={{ width: "100%" }}>
                  {message()}
                </Label>
              )}
            </If>
          </>
        )}
      </If>
    </>
  );

  const pad = {
    paddingVertical: space[8],
    paddingHorizontal: space[12],
    gap: space[8],
  };
  /** Asked of a host with no `inbox.answer`: the request, to read. */
  const readOnly = (): JSX.Element => (
    <View testID={`question-${props.item.id}`} style={pad}>
      {body()}
    </View>
  );

  // A phone's sheet: the request, and the one answer a phone may give.
  if (props.sheet === true) {
    return (
      <View
        testID={`question-${props.item.id}`}
        style={{ ...grow, backgroundColor: c().canvas }}
      >
        <SmoothScroll style={grow} scrollbar={false}>
          <View
            style={{
              paddingTop: space[4],
              paddingHorizontal: space[16],
              paddingBottom: space[16],
              gap: space[12],
            }}
          >
            {body()}
          </View>
        </SmoothScroll>
        <If when={answerable()}>
          <View
            style={{
              ...row,
              height: space[64],
              paddingHorizontal: space[16],
              flexShrink: 0,
              justifyContent: "flex-end",
              borderTopWidth: 1,
              borderColor: c().border,
            }}
          >
            <Button
              label={uiText("computerUseRefuse")}
              tone="plain"
              size={control.touch}
              disabled={locked()}
              busy={busyKey() === "refuse"}
              onPress={(): void => {
                void refuse();
              }}
            />
          </View>
        </If>
      </View>
    );
  }

  if (props.inline === true) {
    return (
      <View testID={`question-${props.item.id}`}>
        {body()}
        <If when={answerable()}>
          <View
            testID={`question-actions-${props.item.id}`}
            style={{
              ...row,
              flexWrap: "wrap",
              gap: space[4],
              paddingTop: space[8],
            }}
          >
            {actions()}
          </View>
        </If>
      </View>
    );
  }

  return (
    <If when={answerable()} else={readOnly()}>
      <QuestionFrame
        id={props.item.id}
        testID={`question-${props.item.id}`}
        docked={props.docked}
        bodyTestID={`question-body-${props.item.id}`}
        actionsTestID={`question-actions-${props.item.id}`}
        separateActions
        agentId={props.item.agentId}
        actions={actions()}
      >
        <View style={pad}>{body()}</View>
      </QuestionFrame>
    </If>
  );
}
