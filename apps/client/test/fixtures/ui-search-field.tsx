import { mount, signal, Text, View } from "nsh";
import { SearchField } from "../../src/ui";

function App() {
  const query = signal("");
  return (
    <View>
      <SearchField
        label="Search items"
        value={query()}
        compact
        onChange={(value) => {
          query.set(value);
        }}
      />
      <SearchField
        label="Search files"
        value={query()}
        clearLabel="Clear files"
        onChange={(value) => {
          query.set(value);
        }}
      />
      <Text>{`q:${query()}`}</Text>
    </View>
  );
}

mount(() => <App />);
