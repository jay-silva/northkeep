import type { StorePort, StoreTransaction } from './subscription-flow';

/**
 * The App Store through modules/app-subscription. Null when this build has no
 * such module (Android, an older build), and the screen then sells nothing.
 *
 * NEEDS ON-DEVICE VALIDATION: the purchase sheet and Apple's manage page.
 */
interface Native extends Omit<StorePort, 'onTransaction'> {
  addListener(event: 'onTransaction', listener: (tx: StoreTransaction) => void): { remove(): void };
}

export async function appStore(): Promise<StorePort | null> {
  const { requireOptionalNativeModule } = await import('expo');
  const native = requireOptionalNativeModule<Native>('AppSubscription');
  if (native === null) return null;
  return {
    product: (id) => native.product(id),
    purchase: (id, purchaseId) => native.purchase(id, purchaseId),
    owned: (id) => native.owned(id),
    finish: (id) => native.finish(id),
    restore: () => native.restore(),
    manage: () => native.manage(),
    onTransaction: (listener) => {
      const sub = native.addListener('onTransaction', listener);
      return () => sub.remove();
    },
  };
}
