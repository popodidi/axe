package io.axeos.network

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class NetworkWatchModule : Module() {
  private var callback: ConnectivityManager.NetworkCallback? = null
  private var lastNetwork: Long? = null

  override fun definition() = ModuleDefinition {
    Name("NetworkWatch")
    Events("onNetworkChange")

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

  private fun start() {
    if (callback != null) return
    val cm = manager() ?: return
    lastNetwork = null
    val cb = object : ConnectivityManager.NetworkCallback() {
      override fun onAvailable(network: Network) {
        val id = network.networkHandle
        val prev = lastNetwork
        lastNetwork = id
        if (prev != null && prev != id) {
          sendEvent("onNetworkChange", emptyMap<String, Any>())
        }
      }

      override fun onLost(network: Network) {
        if (lastNetwork == network.networkHandle) {
          lastNetwork = -1L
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
    try {
      manager()?.unregisterNetworkCallback(cb)
    } catch (_: IllegalArgumentException) {
      // Already unregistered.
    }
  }
}
