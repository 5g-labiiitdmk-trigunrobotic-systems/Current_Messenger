import CoreTelephony
import ExpoModulesCore

/**
 * Issue 47 (SIM binding, iPhone). iOS gives apps no SIM details at all, so
 * the Android approach (fingerprint the SIM) is impossible here. What Apple
 * does offer, from iOS 27, without any special entitlement, is
 * CTCellularPlanStatus "plan continuity": after the user allows it once for
 * their phone number, the app can ask "does this iPhone have an active
 * cellular plan for this number?" and gets yes/no plus high/low confidence.
 *
 * Like the Android module, this file makes NO decisions. It passes Apple's
 * answers to JS as plain strings; the rules (grace period, warnings,
 * blocking) live in src/lib/simBindingLogic.ts where they are tested.
 *
 * The stronger check (UPI device-validation token tied to the SIM's ICCID)
 * needs Apple's com.apple.developer.upi-device-validation entitlement,
 * which has been requested; it can be added here once granted.
 *
 * Apple's completion-handler versions are used (wrapped in continuations)
 * because their exact names are the ones in Apple's documentation.
 */
public class SimBindingModule: Module {
  public func definition() -> ModuleDefinition {
    Name("SimBinding")

    // Older iPhones (iOS 26 and below) do not have the check at all; JS
    // shows them a warn-only notice instead (Husenbasha's decision).
    Function("isPlanCheckSupported") { () -> Bool in
      if #available(iOS 27.0, *) {
        return true
      }
      return false
    }

    // Shows Apple's own permission prompt for this number (E.164, e.g.
    // +919876543210). Returns "authorized", "denied", "restricted" (Apple:
    // checks are not available for this number) or "unsupported".
    AsyncFunction("requestPlanAuthorization") { (phone: String) async throws -> String in
      guard #available(iOS 27.0, *) else { return "unsupported" }
      let status: CTCellularPlanStatusAuthorization = try await withCheckedThrowingContinuation { cont in
        CTCellularPlanStatus.requestAuthorization(forPhoneNumber: phone) { status, error in
          if let error { cont.resume(throwing: error) } else { cont.resume(returning: status) }
        }
      }
      return Self.describe(status)
    }

    // Same answer as above but never shows a prompt, so it is safe to call
    // on every check.
    AsyncFunction("getPlanAuthorization") { (phone: String) async throws -> String in
      guard #available(iOS 27.0, *) else { return "unsupported" }
      let status: CTCellularPlanStatusAuthorization = try await withCheckedThrowingContinuation { cont in
        CTCellularPlanStatus.getAuthorizationStatus(forPhoneNumber: phone) { status, error in
          if let error { cont.resume(throwing: error) } else { cont.resume(returning: status) }
        }
      }
      return Self.describe(status)
    }

    // The actual check. Apple: call only after "authorized".
    // Returns { available: Bool, highConfidence: Bool }.
    AsyncFunction("getPlanHint") { (phone: String) async throws -> [String: Bool] in
      guard #available(iOS 27.0, *) else { return ["available": false, "highConfidence": false] }
      let result: (CTCellularPlanStatusAvailability, CTCellularPlanStatusAvailabilityConfidence) =
        try await withCheckedThrowingContinuation { cont in
          CTCellularPlanStatus.getHintForPhoneNumber(phone) { availability, confidence, error in
            if let error { cont.resume(throwing: error) } else { cont.resume(returning: (availability, confidence)) }
          }
        }
      return [
        "available": result.0 == .available,
        "highConfidence": result.1 == .high,
      ]
    }
  }

  @available(iOS 27.0, *)
  private static func describe(_ status: CTCellularPlanStatusAuthorization) -> String {
    switch status {
    case .authorized: return "authorized"
    case .notAuthorized: return "denied"
    case .restricted: return "restricted"
    // Apple documents only the three cases above for the request; any
    // other value (for example "not asked yet") means: ask the user.
    default: return "not_determined"
    }
  }
}
