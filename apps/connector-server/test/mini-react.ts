/* eslint-disable @typescript-eslint/no-explicit-any */
/** Just enough of React to run one provider and read the value it gives out. */
let slots: any[] = [];
let at = 0;
let dirty = false;
let effects: Array<() => void> = [];
const same = (a?: any[], b?: any[]) => !!a && !!b && a.length === b.length && a.every((x, i) => Object.is(x, b[i]));

export function useState(init: any) {
  const slot = (slots[at++] ??= { v: typeof init === 'function' ? init() : init });
  slot.set ??= (next: any) => {
    const v = typeof next === 'function' ? next(slot.v) : next;
    if (!Object.is(v, slot.v)) {
      slot.v = v;
      dirty = true;
    }
  };
  return [slot.v, slot.set];
}
export const useRef = (v: any) => (slots[at++] ??= { current: v });
export function useMemo(make: () => any, deps: any[]) {
  const i = at++;
  if (!slots[i] || !same(slots[i].deps, deps)) slots[i] = { v: make(), deps };
  return slots[i].v;
}
export const useCallback = (f: any, deps: any[]) => useMemo(() => f, deps);
export function useEffect(run: any, deps?: any[]) {
  const slot = (slots[at++] ??= {});
  if (same(slot.deps, deps)) return;
  slot.deps = deps ?? [];
  effects.push(() => {
    slot.stop?.();
    slot.stop = run();
  });
}
export const createContext = (v: any) => ({ Provider: 'Provider', v });
export const useContext = (c: any) => c.v;
export const jsx = (type: any, props: any) => ({ type, props });
export const jsxs = jsx;
export const jsxDEV = jsx;
export const createElement = jsx;
export const Fragment = 'Fragment';
export default { createContext, useState, useRef, useMemo, useCallback, useEffect, useContext, createElement, Fragment };

export function mount(Provider: any): { readonly value: any; unmount(): void } {
  slots = [];
  effects = [];
  let out: any;
  const draw = () => {
    do {
      dirty = false;
      at = 0;
      out = Provider({ children: null });
      const run = effects;
      effects = [];
      run.forEach((f) => f());
    } while (dirty);
  };
  draw();
  const timer = setInterval(() => dirty && draw(), 2);
  return {
    get value() {
      if (dirty) draw();
      return out.props.value;
    },
    unmount: () => clearInterval(timer),
  };
}
