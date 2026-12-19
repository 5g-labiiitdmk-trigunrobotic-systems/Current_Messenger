package expo.modules.simbinding

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import android.telephony.SubscriptionInfo
import android.telephony.SubscriptionManager
import android.telephony.TelephonyManager
import android.util.Log
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

/**
 * Issue 46 (SIM binding, Android). Reads which SIM cards are in the phone
 * right now and hands the raw facts to JS. It makes NO decisions: whether
 * the SIM matches, grace periods and blocking all live in
 * src/lib/simBindingLogic.ts, which is plain TypeScript and can be tested
 * without a phone. Keeping this file small and decision-free is deliberate,
 * because Kotlin can only be compiled inside the EAS build, not in our test
 * set-up.
 *
 * Why these fields:
 * - subscriptionId: Android gives every SIM it has ever seen its own id and
 *   keeps reusing that id when the same SIM comes back (it is keyed on the
 *   SIM's serial number internally). A different SIM gets a different id.
 *   Since Android 10 normal apps may not read the SIM serial (ICCID)
 *   itself, this id is the best "which SIM is this" signal we are allowed.
 * - carrierId / mcc / mnc: identify the operator. Mixed into the
 *   fingerprint so a recycled id on another operator cannot match.
 * - slotIndex is reported but NOT used in the fingerprint: moving the same
 *   SIM from slot 1 to slot 2 is not a different SIM.
 * - isDefault: on dual-SIM phones, which SIM to bind to first.
 *
 * Nothing here leaves the phone. JS hashes these values and keeps only the
 * hash, on the device.
 */
class SimBindingModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("SimBinding")

    // Synchronous on purpose: these are quick local system calls (no
    // network), and the JS check runs at app start and on foreground.
    Function("getSnapshot") {
      readSnapshot()
    }
  }

  // The permission IS checked (checkSelfPermission below) before the SIM
  // list is read, but Android's lint cannot follow that and would report
  // MissingPermission; this tells it the check is done by hand.
  @SuppressLint("MissingPermission")
  private fun readSnapshot(): Map<String, Any?> {
    val context: Context = appContext.reactContext
      ?: return snapshot(supported = false, permissionGranted = false, simPresent = false, subs = emptyList())

    // Tablets and some devices have no phone radio at all: SIM binding
    // cannot work there, and JS decides what to do with "not supported".
    if (!context.packageManager.hasSystemFeature(PackageManager.FEATURE_TELEPHONY)) {
      return snapshot(supported = false, permissionGranted = false, simPresent = false, subs = emptyList())
    }

    // READ_PHONE_STATE is a runtime permission. JS asks for it (with an
    // explanation screen first) using React Native's PermissionsAndroid;
    // here we only report whether it is granted.
    val granted = context.checkSelfPermission(Manifest.permission.READ_PHONE_STATE) ==
      PackageManager.PERMISSION_GRANTED

    // The SIM state needs no permission, so even without it we can tell
    // "no SIM at all" apart from "SIM present but we may not look".
    val telephony = context.getSystemService(Context.TELEPHONY_SERVICE) as? TelephonyManager
    val simPresent = telephony?.simState == TelephonyManager.SIM_STATE_READY

    if (!granted) {
      return snapshot(supported = true, permissionGranted = false, simPresent = simPresent, subs = emptyList())
    }

    val subscriptionManager =
      context.getSystemService(Context.TELEPHONY_SUBSCRIPTION_SERVICE) as? SubscriptionManager
    val infos: List<SubscriptionInfo> = try {
      subscriptionManager?.activeSubscriptionInfoList ?: emptyList()
    } catch (e: SecurityException) {
      // Permission withdrawn between the check above and this call.
      Log.w("SimBinding", "activeSubscriptionInfoList refused", e)
      return snapshot(supported = true, permissionGranted = false, simPresent = simPresent, subs = emptyList())
    }

    val defaultId = SubscriptionManager.getDefaultSubscriptionId()
    val subs = infos.map { info -> describe(info, defaultId) }
    // A listed subscription is itself proof a SIM is in, which covers
    // dual-SIM phones where the default slot happens to be empty.
    return snapshot(supported = true, permissionGranted = true, simPresent = simPresent || subs.isNotEmpty(), subs = subs)
  }

  @Suppress("DEPRECATION")
  private fun describe(info: SubscriptionInfo, defaultId: Int): Map<String, Any?> {
    // mccString/mncString exist from Android 10 (API 29); older versions
    // only have the numeric getters, which drop leading zeros in the MNC.
    // Both forms are only ever compared with themselves on the same phone,
    // so the difference does not matter for matching.
    val mcc = if (Build.VERSION.SDK_INT >= 29) info.mccString ?: "" else info.mcc.toString()
    val mnc = if (Build.VERSION.SDK_INT >= 29) info.mncString ?: "" else info.mnc.toString()
    val carrierId = if (Build.VERSION.SDK_INT >= 28) info.carrierId else -1
    val embedded = if (Build.VERSION.SDK_INT >= 28) info.isEmbedded else false
    return mapOf(
      "subscriptionId" to info.subscriptionId,
      "slotIndex" to info.simSlotIndex,
      "carrierId" to carrierId,
      "mcc" to mcc,
      "mnc" to mnc,
      "isEmbedded" to embedded,
      "isDefault" to (info.subscriptionId == defaultId),
    )
  }

  private fun snapshot(
    supported: Boolean,
    permissionGranted: Boolean,
    simPresent: Boolean,
    subs: List<Map<String, Any?>>,
  ): Map<String, Any?> = mapOf(
    "supported" to supported,
    "permissionGranted" to permissionGranted,
    "simPresent" to simPresent,
    "subscriptions" to subs,
  )
}
