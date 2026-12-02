// Listeners that belong to one element: when the element is replaced (a new key), they move with it.

type Handlers = Record<string, (e: Event) => void>;

/**
 * Binds the handlers that `make` gives for an element to that element, and to it alone. Binding the same element again does
 * nothing (an event that came between unbinding and binding would be lost); another element, or null, lets the old one go.
 * The handlers should read what changes from refs, so that they need not be bound anew.
 */
export class ElementEvents<E extends EventTarget> {
  private el: E | null = null;
  private handlers: Handlers = {};

  constructor(private readonly make: (el: E) => Handlers) {}

  bind(el: E | null): void {
    if (el === this.el) return;
    this.unbind();
    this.el = el;
    if (!el) return;
    this.handlers = this.make(el);
    for (const [type, fn] of Object.entries(this.handlers)) el.addEventListener(type, fn);
  }

  dispose(): void {
    this.unbind();
    this.el = null;
  }

  private unbind(): void {
    const { el } = this;
    if (el) for (const [type, fn] of Object.entries(this.handlers)) el.removeEventListener(type, fn);
    this.handlers = {};
  }
}
