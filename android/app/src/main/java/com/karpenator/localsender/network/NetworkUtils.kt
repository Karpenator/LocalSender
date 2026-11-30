package com.karpenator.localsender.network

import java.net.Inet4Address
import java.net.NetworkInterface
import java.util.Collections
import java.util.Locale

object NetworkUtils {

    data class LocalInterfaceInfo(
        val name: String,
        val address: String,
        val prefixLength: Int,
        val broadcast: String?
    )

    fun getLocalInterfaces(): List<LocalInterfaceInfo> {
        val result = mutableListOf<LocalInterfaceInfo>()
        val interfaces = try {
            NetworkInterface.getNetworkInterfaces()
        } catch (_: Exception) {
            null
        } ?: return result

        for (iface in Collections.list(interfaces)) {
            val usable = try {
                iface.isUp && !iface.isLoopback
            } catch (_: Exception) {
                false
            }
            if (!usable) continue

            val lowerName = iface.name.lowercase(Locale.US)
            // Пропускаем мобильные сотовые и туннельные интерфейсы для локального LAN-обмена
            if (lowerName.startsWith("rmnet") ||
                lowerName.startsWith("ccmni") ||
                lowerName.startsWith("dummy")
            ) {
                continue
            }

            for (ifaceAddr in iface.interfaceAddresses) {
                val inet = ifaceAddr.address
                if (inet is Inet4Address && !inet.isLoopbackAddress) {
                    val hostAddr = inet.hostAddress ?: continue
                    if (hostAddr.startsWith("169.254.")) continue
                    val prefix = ifaceAddr.networkPrefixLength.toInt().coerceIn(0, 32)
                    val bcast = ifaceAddr.broadcast?.hostAddress ?: computeBroadcast(hostAddr, prefix)
                    result.add(
                        LocalInterfaceInfo(
                            name = iface.name,
                            address = hostAddr,
                            prefixLength = prefix,
                            broadcast = bcast
                        )
                    )
                }
            }
        }
        return result
    }

    fun computeBroadcast(ip: String, prefixLength: Int): String? {
        if (prefixLength <= 0 || prefixLength >= 32) return null
        val parts = ip.split('.').map { it.toIntOrNull() ?: return null }
        if (parts.size != 4) return null

        val ipInt = (parts[0] shl 24) or (parts[1] shl 16) or (parts[2] shl 8) or parts[3]
        val mask = (-1 shl (32 - prefixLength))
        val bcast = ipInt or mask.inv()
        return listOf(
            (bcast ushr 24) and 0xFF,
            (bcast ushr 16) and 0xFF,
            (bcast ushr 8) and 0xFF,
            bcast and 0xFF
        ).joinToString(".")
    }

    fun getPrimaryLocalIp(): String {
        val all = getLocalInterfaces()
        if (all.isEmpty()) return "127.0.0.1"

        // Приоритет Wi-Fi / Hotspot / Ethernet / USB RNDIS в приватных подсетях
        val lanPreferred = all.firstOrNull { info ->
            val n = info.name.lowercase(Locale.US)
            isPrivateIpv4(info.address) && (
                n.startsWith("wlan") ||
                    n.startsWith("ap") ||
                    n.startsWith("swlan") ||
                    n.startsWith("eth") ||
                    n.startsWith("rndis")
                )
        }
        if (lanPreferred != null) return lanPreferred.address

        val anyPrivate = all.firstOrNull { isPrivateIpv4(it.address) }
        if (anyPrivate != null) return anyPrivate.address

        return all.first().address
    }

    fun isOwnAddress(ip: String): Boolean {
        if (ip == "127.0.0.1") return true
        return getLocalInterfaces().any { it.address == ip }
    }

    fun getBroadcastAddresses(): List<String> {
        val result = linkedSetOf<String>()
        for (info in getLocalInterfaces()) {
            if (!info.broadcast.isNullOrBlank()) {
                result.add(info.broadcast)
            }
        }
        result.add("255.255.255.255")
        return result.toList()
    }

    fun getSubnetScanTargets(): List<String> {
        val targets = linkedSetOf<String>()
        for (info in getLocalInterfaces()) {
            if (info.prefixLength < 24 || !isPrivateIpv4(info.address)) continue
            val prefix = info.address.split('.').take(3).joinToString(".")
            for (host in 1..254) {
                val candidate = "$prefix.$host"
                if (candidate != info.address) {
                    targets.add(candidate)
                }
            }
        }
        return targets.toList()
    }

    fun isPrivateIpv4(ip: String): Boolean {
        if (ip.startsWith("192.168.") || ip.startsWith("10.")) return true
        if (ip.startsWith("172.")) {
            val second = ip.split('.').getOrNull(1)?.toIntOrNull() ?: return false
            return second in 16..31
        }
        return false
    }
}
