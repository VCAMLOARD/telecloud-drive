package com.telecloud.drive

import androidx.biometric.BiometricManager
import androidx.biometric.BiometricPrompt
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Fingerprint
import androidx.compose.material.icons.filled.Lock
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import androidx.fragment.app.FragmentActivity

@Composable
fun ScreenLockGate(
    prefs: AppPrefs,
    activity: FragmentActivity?,
    onUnlocked: () -> Unit
) {
    val context = LocalContext.current
    var pinInput by remember { mutableStateOf("") }
    var errMsg by remember { mutableStateOf<String?>(null) }

    val canUseBiometric = remember(prefs.biometricEnabled, activity) {
        if (!prefs.biometricEnabled || activity == null) false
        else {
            val bm = BiometricManager.from(context)
            bm.canAuthenticate(BiometricManager.Authenticators.BIOMETRIC_WEAK) == BiometricManager.BIOMETRIC_SUCCESS
        }
    }

    fun launchBiometric() {
        val act = activity ?: return
        val executor = ContextCompat.getMainExecutor(act)
        val prompt = BiometricPrompt(
            act,
            executor,
            object : BiometricPrompt.AuthenticationCallback() {
                override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
                    onUnlocked()
                }
                override fun onAuthenticationError(errorCode: Int, errString: CharSequence) {
                    if (errorCode != BiometricPrompt.ERROR_NEGATIVE_BUTTON &&
                        errorCode != BiometricPrompt.ERROR_USER_CANCELED
                    ) {
                        errMsg = errString.toString()
                    }
                }
            }
        )
        val info = BiometricPrompt.PromptInfo.Builder()
            .setTitle("Unlock TeleCloud Drive")
            .setSubtitle("Use your fingerprint or face biometric")
            .setNegativeButtonText("Use PIN")
            .build()
        prompt.authenticate(info)
    }

    LaunchedEffect(canUseBiometric) {
        if (canUseBiometric) {
            launchBiometric()
        }
    }

    Box(modifier = Modifier.fillMaxSize().padding(20.dp), contentAlignment = Alignment.Center) {
        Card(
            modifier = Modifier.fillMaxWidth(),
            colors = CardDefaults.cardColors(containerColor = Color(0xFF111827))
        ) {
            Column(
                modifier = Modifier.padding(22.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
                horizontalAlignment = Alignment.CenterHorizontally
            ) {
                Icon(
                    Icons.Default.Lock,
                    contentDescription = null,
                    tint = Color(0xFF38BDF8),
                    modifier = Modifier.size(44.dp)
                )
                Text("TeleCloud Drive Locked", style = MaterialTheme.typography.headlineSmall, fontWeight = FontWeight.Bold)
                Text("Enter your 4-6 digit PIN to open your cloud files.", color = Color(0xFF94A3B8))
                OutlinedTextField(
                    value = pinInput,
                    onValueChange = { s ->
                        if (s.length <= 6 && s.all { it.isDigit() }) {
                            pinInput = s
                            errMsg = null
                            val plen = prefs.pinLength
                            if (plen >= 4 && s.length == plen) {
                                val lockSec = prefs.pinLockRemainingSec()
                                if (lockSec > 0) {
                                    errMsg = "Too many wrong attempts. Try again in ${lockSec}s."
                                    pinInput = ""
                                } else if (prefs.attemptPin(s)) {
                                    pinInput = ""
                                    onUnlocked()
                                } else {
                                    val left = prefs.pinLockRemainingSec()
                                    errMsg = if (left > 0) "Too many wrong attempts. Locked for ${left}s." else "Incorrect PIN"
                                    pinInput = ""
                                }
                            }
                        }
                    },
                    label = { Text("Enter PIN") },
                    visualTransformation = PasswordVisualTransformation(),
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.NumberPassword),
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth()
                )
                if (errMsg != null) {
                    Text(errMsg!!, color = Color(0xFFFCA5A5))
                }
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(8.dp)
                ) {
                    Button(
                        modifier = Modifier.weight(1f),
                        onClick = {
                            val lockSec = prefs.pinLockRemainingSec()
                            if (lockSec > 0) {
                                errMsg = "Too many wrong attempts. Try again in ${lockSec}s."
                                pinInput = ""
                            } else if (prefs.attemptPin(pinInput)) {
                                pinInput = ""
                                onUnlocked()
                            } else {
                                val left = prefs.pinLockRemainingSec()
                                errMsg = if (left > 0) "Too many wrong attempts. Locked for ${left}s." else "Incorrect PIN"
                                pinInput = ""
                            }
                        }
                    ) { Text("Unlock") }

                    if (canUseBiometric) {
                        OutlinedButton(onClick = { launchBiometric() }) {
                            Icon(Icons.Default.Fingerprint, contentDescription = null)
                            Spacer(Modifier.width(6.dp))
                            Text("Biometric")
                        }
                    }
                }
                Spacer(Modifier.height(2.dp))
            }
        }
    }
}
