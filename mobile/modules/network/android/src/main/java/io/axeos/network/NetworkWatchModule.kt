package io.axeos.network

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class NetworkWatchModule : Module() {
  private var callback: ConnectivityManager.NetworkCallback? = null
  private var lastNetwork: Long? = null
  private var lastMetered: Boolean? = null

  override fun definition() = ModuleDefinition {
    Name("NetworkWatch")
    Events("onNetworkChange")

    Function("isMetered") {
      currentMetered()
    }

    OnStartObserving {
      start()
    }

    OnStopObserving {
      stop()
    }

    OnDestroy {
      stop()
    }
  }

  private fun manager(): ConnectivityManager? =
    appContext.reactContext?.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager

  private fun currentMetered(): Boolean {
    val cm = manager() ?: return true
    val net = cm.activeNetwork ?: return true
    val caps = cm.getNetworkCapabilities(net) ?: return true
    return !caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED)
  }

  private fun start() {
    if (callback != null) return
    val cm = manager() ?: return
    lastNetwork = null
    lastMetered = null
    val cb = object : ConnectivityManager.NetworkCallback() {
      override fun onAvailable(network: Network) {
        val id = network.networkHandle
        val prev = lastNetwork
        val metered = currentMetered()
        lastNetwork = id
        lastMetered = metered
        if (prev != null && prev != id) {
          sendEvent("onNetworkChange", mapOf("metered" to metered))
        }
      }

      override fun onCapabilitiesChanged(network: Network, caps: NetworkCapabilities) {
        if (lastNetwork != null && lastNetwork != network.networkHandle) return
        val metered = !caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED)
        val prev = lastMetered
        lastMetered = metered
        if (prev != null && prev != metered) {
          sendEvent("onNetworkChange", mapOf("metered" to metered))
        }
      }

      override fun onLost(network: Network) {
        if (lastNetwork == network.networkHandle) {
          lastNetwork = -1L
          lastMetered = true
        }
      }
    }
    try {
      cm.registerDefaultNetworkCallback(cb)
      callback = cb
    } catch (_: SecurityException) {
      // Permission absent; leave unwatched.
    }
  }

  private fun stop() {
    val cb = callback ?: return
    callback = null
    lastNetwork = null
    lastMetered = null
    try {
      manager()?.unregisterNetworkCallback(cb)
    } catch (_: IllegalArgumentException) {
      // Already unregistered.
    }
  }
}
