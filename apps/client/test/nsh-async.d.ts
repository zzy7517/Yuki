// nsh awaits the promise returned by the body, including its rejection.
// Its bundled declaration only describes synchronous test bodies.
export type AsyncTestBody = () => Promise<void>;

declare module "nsh/test" {
  function test(
    name: string,
    body: AsyncTestBody,
    timeout?: number | null,
  ): void;
}
