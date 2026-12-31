import { type JSX, mount, signal, Text, View } from "nsh";

import {
  CheckControl,
  FormCheckbox,
  SettingSwitch,
  RadioGroup,
  RadioOption,
  ToggleSwitch,
  space,
} from "../../src/ui";

const options = [
  { id: "Ada", disabled: false },
  { id: "Bo", disabled: true },
  { id: "Ivy", disabled: false },
];

function App(): JSX.Element {
  const chosen = signal("Ada");
  const presses = signal(0);
  const agreed = signal(false);
  const enabled = signal(true);
  return (
    <View>
      <RadioGroup label="Agent" items={options}>
        <Each of={options} key={(option) => option.id}>
          {(option) => (
            <RadioOption
              id={option().id}
              card
              label={option().id}
              checked={chosen() === option().id}
              onSelect={() => {
                chosen.set(option().id);
                presses.update((count) => count + 1);
              }}
            >
              <Text>{option().id}</Text>
            </RadioOption>
          )}
        </Each>
      </RadioGroup>
      <Text>{`chosen:${chosen()} presses:${presses()}`}</Text>
      <CheckControl
        testID="agree"
        label="Agree"
        checked={agreed()}
        size={space[16]}
        onChange={(next) => {
          agreed.set(next);
        }}
      />
      <ToggleSwitch
        label="Enable sync"
        checked={enabled()}
        compact
        onChange={(next) => {
          enabled.set(next);
        }}
      />
      <SettingSwitch
        name="Sync files"
        hint="Includes shared folders"
        checked={enabled()}
        onChange={(value) => {
          enabled.set(value);
        }}
      />
      <FormCheckbox
        label="Include logs"
        checked={agreed()}
        disabled={!enabled()}
        onChange={(value) => {
          agreed.set(value);
        }}
      />
      <Text>{`agreed:${agreed()} enabled:${enabled()}`}</Text>
    </View>
  );
}

mount(() => <App />);
