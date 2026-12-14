import ExpoModulesCore
import StoreKit
import UIKit

/**
 * The App Store subscription (ADR 0110). Every call hands back what Apple
 * signed; our server checks the signature and decides who has paid. A purchase
 * stays unfinished until the server has stored it, so Apple offers it again at
 * the next launch if anything went wrong in between.
 */
public class AppSubscriptionModule: Module {
  private var updates: Task<Void, Never>?

  public func definition() -> ModuleDefinition {
    Name("AppSubscription")
    Events("onTransaction")

    // Purchases that finish outside a call here: a parent's approval, a renewal, a refund.
    OnStartObserving {
      self.updates?.cancel()
      self.updates = Task { [weak self] in
        for await result in StoreKit.Transaction.updates {
          self?.sendEvent("onTransaction", Self.record(result))
        }
      }
    }

    OnStopObserving {
      self.updates?.cancel()
      self.updates = nil
    }

    AsyncFunction("product") { (id: String) async throws -> [String: String]? in
      guard let product = try await Product.products(for: [id]).first else { return nil }
      return ["name": product.displayName, "price": product.displayPrice]
    }

    AsyncFunction("purchase") { (id: String, purchaseId: String) async throws -> [String: String] in
      guard let token = UUID(uuidString: purchaseId),
        let product = try await Product.products(for: [id]).first
      else { return ["state": "unavailable"] }
      switch try await product.purchase(options: [.appAccountToken(token)]) {
      case .success(let result):
        return Self.record(result).merging(["state": "bought"]) { first, _ in first }
      case .pending:
        return ["state": "pending"]
      case .userCancelled:
        return ["state": "cancelled"]
      @unknown default:
        return ["state": "cancelled"]
      }
    }

    // What this Apple Account owns now, and anything the server has not confirmed yet.
    AsyncFunction("owned") { (id: String) async -> [[String: String]] in
      var found: [[String: String]] = []
      for await result in StoreKit.Transaction.currentEntitlements where result.unsafePayloadValue.productID == id {
        found.append(Self.record(result))
      }
      for await result in StoreKit.Transaction.unfinished where result.unsafePayloadValue.productID == id {
        let next = Self.record(result)
        if !found.contains(where: { $0["id"] == next["id"] }) { found.append(next) }
      }
      return found
    }

    AsyncFunction("finish") { (id: String) async in
      for await result in StoreKit.Transaction.unfinished where String(result.unsafePayloadValue.id) == id {
        await result.unsafePayloadValue.finish()
      }
    }

    // Asks Apple again; may show Apple's sign-in. Only for a tap on Restore Purchases.
    AsyncFunction("restore") { () async throws in
      try await AppStore.sync()
    }

    AsyncFunction("manage") { () async throws in
      try await Self.openManagePage()
    }
  }

  private static func record(_ result: VerificationResult<StoreKit.Transaction>) -> [String: String] {
    ["id": String(result.unsafePayloadValue.id), "signed": result.jwsRepresentation]
  }

  @MainActor
  private static func openManagePage() async throws {
    let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
    guard let scene = scenes.first(where: { $0.activationState == .foregroundActive }) ?? scenes.first else { return }
    try await AppStore.showManageSubscriptions(in: scene)
  }
}
