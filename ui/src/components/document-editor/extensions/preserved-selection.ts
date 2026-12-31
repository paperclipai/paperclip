import { Selection } from "@tiptap/extensions";
import { Plugin } from "@tiptap/pm/state";

export const PreservedSelection = Selection.extend({
  addProseMirrorPlugins() {
    let isClicked = false;
    return [
      new Plugin({
        props: {
          handleDOMEvents: {
            mousedown: (_view, event) => {
              isClicked = event.button === 0 && !event.shiftKey;
              return false;
            },
            mouseup: () => {
              isClicked = false;
              return false;
            },
          },
        },
      }),
      ...(this.parent?.() ?? []).map(({ spec }) => {
        const { focus, ...events } = spec.props?.handleDOMEvents ?? {};
        return new Plugin({
          ...spec,
          props: {
            ...spec.props,
            handleDOMEvents: {
              ...events,
              focus(view, event) {
                return !isClicked && focus?.call(this, view, event);
              },
            },
          },
        });
      }),
    ];
  },
});
