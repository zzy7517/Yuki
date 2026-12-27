import { mount, signal, Text, View } from "nsh";

import { EmptyState } from "../../src/components/empty-state";
import { Empty, Button } from "../../src/ui";

// An empty state at each size, and what a failure keeps. The buttons at the top choose what the
// regions hold: nothing (two ways out are offered, one is drawn) or a failure with its raw problem.
function Fixture() {
  const mode = signal<"empty" | "failed">("empty");
  const presses = signal(0);
  const count = () => {
    presses.set(presses() + 1);
  };
  const actions = [
    { label: "First way out", onPress: count },
    { label: "Second way out", onPress: count },
  ];
  const failure = () => ({
    title: "Notes didn't load",
    description: "The host didn't answer in time.",
    retry: count,
    problem: new TypeError("ECONNREFUSED 127.0.0.1:8787"),
  });
  return (
    <View style={{ flex: 1 }}>
      <View style={{ flexDirection: "row" }}>
        <Button
          label="Set empty"
          onPress={() => {
            mode.set("empty");
          }}
        />
        <Button
          label="Set failed"
          onPress={() => {
            mode.set("failed");
          }}
        />
        <Text>{`presses:${presses()}`}</Text>
      </View>
      <View style={{ flexDirection: "row", flex: 1 }}>
        <View style={{ flex: 1 }}>
          <EmptyState
            testID="page"
            size="page"
            status={mode() === "failed" ? "error" : "empty"}
            loading={null}
            error={failure()}
            empty={{
              title: "No notes yet",
              description: "Make one; each note keeps its own history.",
              actions,
            }}
          />
        </View>
        <View style={{ flex: 1, padding: 16, gap: 16 }}>
          <EmptyState
            testID="card"
            size="card"
            status="empty"
            loading={null}
            error={null}
            empty={{
              title: "No sources yet",
              description: "Add one so agents have a model.",
              actions,
            }}
          />
          <EmptyState
            testID="row"
            size="row"
            status={mode() === "failed" ? "error" : "empty"}
            loading={null}
            error={failure()}
            empty={{ title: "No hosts yet", actions }}
          />
          <View style={{ height: 160, position: "relative" }}>
            <Empty
              testID="bare"
              title="Nothing here"
              description="It fills in once it is connected"
            >
              <Text>One button at most</Text>
            </Empty>
          </View>
        </View>
      </View>
    </View>
  );
}

mount(() => <Fixture />);
