import type { JSX } from "nsh";
import { ImageViewer } from "shadcn-nsh/image-viewer";
import { createDismissable, trackPopup } from "./behaviors/dismissable";

/** A single, already resolved picture. The caller owns loading and cache identity. */
export function FullscreenImage(props: {
  src: string;
  caption: string;
  onClose: () => void;
}): JSX.Element {
  trackPopup(() => true);
  createDismissable({ onDismiss: props.onClose });
  return (
    <ImageViewer
      testID="fullscreen-image"
      image={{ src: props.src, alt: props.caption }}
      accessibilityLabel={props.caption}
      closeOnEscape={false}
      onClose={props.onClose}
    />
  );
}
