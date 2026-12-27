// nsh awaits the promise returned by the body, including its rejection.
// Its bundled declaration only describes synchronous test bodies.
import "nsh/test";

declare module "nsh/test" {
  function test(
    name: string,
    body: () => Promise<void>,
    timeout?: number | null,
  ): void;
}
