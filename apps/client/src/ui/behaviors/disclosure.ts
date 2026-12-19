import { signal } from "nsh";
import { foldNext } from "../../components/motion";

interface DisclosureOptions {
  open?: () => boolean;
  defaultOpen?: boolean;
  /** Whether what opens makes way for the rows around it (`motion.fold`): yes, unless a caller
   * says otherwise. */
  animated?: boolean;
  onOpenChange?: (open: boolean) => void;
}

/**
 * Atomic disclosure (expand/collapse) behavior with optional LayoutAnimation fold transition.
 */
export function createDisclosure(options: DisclosureOptions = {}): {
  open: () => boolean;
  setOpen: (next: boolean) => void;
  toggle: () => void;
  triggerState: () => { expanded: boolean };
} {
  const own = signal(options.defaultOpen ?? false);
  const open = (): boolean => (options.open ? options.open() : own());
  const animated = (): boolean => options.animated ?? true;

  function setOpen(next: boolean): void {
    if (next === open()) {
      return;
    }
    if (animated()) {
      foldNext();
    }
    if (!options.open) {
      own.set(next);
    }
    options.onOpenChange?.(next);
  }

  return {
    open,
    setOpen,
    toggle: (): void => setOpen(!open()),
    triggerState: (): { expanded: boolean } => ({ expanded: open() }),
  };
}
