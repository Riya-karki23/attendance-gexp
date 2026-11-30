import { memo, useEffect, useRef, useState } from 'react';
import * as Location from 'expo-location';
import * as ImagePicker from 'expo-image-picker';
import * as Application from 'expo-application';
import { ImageManipulator, SaveFormat } from 'expo-image-manipulator';
import * as Crypto from 'expo-crypto';
import {
  ActivityIndicator,
  Alert,
  AppState,
  Image,
  FlatList,
  Keyboard,
  KeyboardAvoidingView,
  Linking,
  Platform,
  Pressable,
  ScrollView,
  StatusBar,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';

const BASE_URL = 'https://gexpl.in';
const GPS_TIMEOUT_MS = 35000;
const MAX_LOCATION_AGE_MS = 60000;
const MAX_LOCATION_ERROR_METERS = 600;
const UPLOAD_TIMEOUT_MS = 45000;

const colors = {
  background: '#F1F5FC',
  white: '#FFFFFF',
  ink: '#152544',
  muted: '#52627D',
  blue: '#2452CA',
  paleBlue: '#ECF1FF',
  border: '#DAE3F2',
  green: '#10674A',
  paleGreen: '#E3F7EE',
  red: '#A62B34',
  paleRed: '#FFF0F1',
};

async function frappeRequest(path, options = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), UPLOAD_TIMEOUT_MS);
  const signal = options.signal
    ? AbortSignal.any
      ? AbortSignal.any([options.signal, controller.signal])
      : options.signal
    : controller.signal;
  try {
    return await readFrappeResponse(path, { ...options, signal });
  } catch (failure) {
    if (controller.signal.aborted) {
      throw new Error('GEXP took too long to respond. Try again.');
    }
    throw failure;
  } finally {
    clearTimeout(timeout);
  }
}

async function readFrappeResponse(path, options) {
  const response = await fetch(`${BASE_URL}${path}`, {
    credentials: 'include',
    ...options,
    headers: {
      Accept: 'application/json',
      ...options.headers,
    },
  });

  const data = await response.json().catch(() => null);

  if (!response.ok) {
    let detail;
    try {
      const messages = JSON.parse(data?._server_messages || '[]');
      const last = messages.at(-1);
      detail = (typeof last === 'string' ? JSON.parse(last) : last)?.message;
    } catch {
      detail = null;
    }

    const message = typeof detail === 'string'
      ? detail.replace(/<[^>]+>/g, '').trim()
      : '';
    const diagnostic = message || data?.exception || '';
    const outside = /within.*(?:radius|meters|metres)|outside.*(?:radius|office|geofence)|(?:radius|geofence).*outside|too far/i.test(diagnostic);
    const outsideWfh = outside && /registered WFH location/i.test(diagnostic);

    const error = new Error(
      response.status === 401 ? 'Your session expired. Please sign in again.'
        : response.status === 403 ? 'You do not have permission for this action. Contact HR.'
        : outsideWfh ? 'Move within 300 m of your registered WFH location and try again.'
        : outside ? 'Move closer to your selected office, then try again with Precise Location turned on.'
        : response.status === 413 ? 'This photo is too large. Please retake it.'
        : response.status >= 500 ? 'Attendance is temporarily unavailable. Please try again shortly.'
        : message || 'We could not complete this request. Please try again.'
    );

    if (outside) {
      error.title = outsideWfh ? 'Outside WFH radius' : 'Outside office radius';
    }

    error.status = response.status;
    throw error;
  }

  return data;
} 

async function ensurePhoneLocation() {
  let permission = await Location.getForegroundPermissionsAsync();
  if (!permission.granted && permission.canAskAgain) {
    permission = await Location.requestForegroundPermissionsAsync();
  }

  if (!permission.granted || permission.android?.accuracy === 'coarse') {
    const message = 'Allow location while using the app and enable Precise Location. Then try again.';
    const error = new Error(message);
    error.title = 'Allow precise location';
    error.openSettings = true;
    throw error;
  }

  if (Platform.OS === 'android' && !(await Location.hasServicesEnabledAsync())) {
    // Android may offer a system dialog to enable location and improve accuracy.
    await Location.enableNetworkProviderAsync().catch(() => {});
  }
  if (!(await Location.hasServicesEnabledAsync())) {
    throw new Error('Turn on Location in your phone settings, then try again.');
  }
}

function isUsablePosition(position) {
  if (!position?.coords || position.mocked || position.coords.mocked) return false;
  const { latitude, longitude, accuracy } = position.coords;
  const age = Date.now() - position.timestamp;
  return Number.isFinite(latitude) && Number.isFinite(longitude)
    && Number.isFinite(accuracy) && accuracy >= 0 && accuracy <= MAX_LOCATION_ERROR_METERS
    && age >= 0 && age <= MAX_LOCATION_AGE_MS;
}

async function getCurrentPosition(preferFresh) {
  await ensurePhoneLocation();

  if (!preferFresh) {
    const recent = await Location.getLastKnownPositionAsync({
      maxAge: 10000,
      requiredAccuracy: 50,
    }).catch(() => null);
    if (isUsablePosition(recent) && Date.now() - recent.timestamp <= 10000
      && recent.coords.accuracy <= 50) return recent;
  }

  let timeout;
  let position;

  try {
    position = await Promise.race([
      Location.getCurrentPositionAsync({
        accuracy: Location.Accuracy.Balanced,
        mayShowUserSettingsDialog: true,
      }),
      new Promise((_, reject) => {
        timeout = setTimeout(() => {
          reject(new Error('Phone did not return a location within 35 seconds.'));
        }, GPS_TIMEOUT_MS);
      }),
    ]);
  } catch {
    const error = new Error(
      'Turn on Precise Location, move to an open area, then try again.'
    );
    error.title = 'Could not get GPS location';
    throw error;
  } finally {
    clearTimeout(timeout);
  }

  if (position?.mocked || position?.coords?.mocked) {
    throw new Error('Turn off simulated location and try again.');
  }

  if (!isUsablePosition(position)) {
    const accuracy = position?.coords?.accuracy;

    if (!Number.isFinite(accuracy)) {
      throw new Error('Phone returned a location without an accuracy value.');
    }

    if (accuracy > MAX_LOCATION_ERROR_METERS) {
      throw new Error(
        `Phone accuracy is ±${Math.round(accuracy)} m. ` +
        `The app allows up to ±${MAX_LOCATION_ERROR_METERS} m.`
      );
    }

    throw new Error('Phone returned an old or invalid location. Try your attendance punch again.');
  }

  return position;
}

function formatDuration(milliseconds) {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));

  return [
    Math.floor(seconds / 3600),
    Math.floor(seconds / 60) % 60,
    seconds % 60,
  ]
    .map(value => String(value).padStart(2, '0'))
    .join(':');
}

function Button({ label, onPress, busy = false, disabled = false, secondary = false }) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled: busy || disabled, busy }}
      disabled={busy || disabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.button,
        secondary && styles.buttonSecondary,
        (pressed || disabled) && styles.dimmed,
      ]}
    >
      {busy && (
        <ActivityIndicator
          size="small"
          color={secondary ? colors.blue : colors.white}
        />
      )}
      <Text style={[styles.buttonText, secondary && styles.buttonTextSecondary]}>
        {label}
      </Text>
    </Pressable>
  );
}

function Brand() {
  return (
    <View style={styles.brandRow}>
      <View style={styles.brandMark}>
        <Text style={styles.brandMarkText}>G</Text>
      </View>
      <Text style={styles.brandText}>GEXP Attendance</Text>
    </View>
  );
}

function ErrorMessage({ message }) {
  if (!message) return null;

  return (
    <View style={styles.errorBox}>
      <Text accessibilityRole="alert" style={styles.errorText}>
        {message}
      </Text>
    </View>
  );
}

function Login({ onLogin }) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const submitting = useRef(false);

  async function login() {
    if (submitting.current) return;

    const usr = username.trim();

    if (!usr || !password) {
      setError('Enter your GEXP username and password.');
      return;
    }

    submitting.current = true;
    setBusy(true);
    setError('');
    Keyboard.dismiss();

    try {
      const data = await frappeRequest('/api/method/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ usr, pwd: password }),
      });

      const message = String(data?.message ?? '').trim().toLowerCase();

      if (!['logged in', 'no app'].includes(message)) {
        setError('GEXP did not confirm sign-in. Check the website for a verification step.');
        return;
      }

      setPassword('');
      onLogin(data.full_name || usr);
    } catch (failure) {
      setError(
        [401, 403].includes(failure.status)
          ? 'Sign-in was rejected. Check your username and password.'
          : failure.status
            ? failure.message
            : 'Could not reach GEXP. Check your internet connection.'
      );
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  return (
    <KeyboardAvoidingView
      style={styles.fill}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
    >
      <ScrollView
        contentContainerStyle={[styles.page, styles.loginPage]}
        keyboardShouldPersistTaps="handled"
      >
        <View style={styles.column}>
          <View style={styles.loginHero}>
            <Brand />
            <Text accessibilityRole="header" style={styles.heroTitle}>Employee attendance</Text>
            <Text style={styles.heroBody}>Sign in with your GEXP account.</Text>
          </View>

          <View style={styles.card}>
            <Text style={styles.label}>Email or username</Text>
            <TextInput
              accessibilityLabel="Email or username"
              style={styles.input}
              placeholder="Enter email or username"
              placeholderTextColor={colors.muted}
              autoCapitalize="none"
              autoCorrect={false}
              autoComplete="username"
              value={username}
              onChangeText={setUsername}
            />

            <Text style={[styles.label, styles.passwordLabel]}>Password</Text>
            <View style={styles.passwordRow}>
              <TextInput
                accessibilityLabel="Password"
                style={styles.passwordInput}
                placeholder="Enter password"
                placeholderTextColor={colors.muted}
                secureTextEntry={!showPassword}
                autoCapitalize="none"
                autoCorrect={false}
                autoComplete="current-password"
                returnKeyType="go"
                value={password}
                onChangeText={setPassword}
                onSubmitEditing={login}
              />
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={showPassword ? 'Hide password' : 'Show password'}
                style={styles.passwordToggle}
                onPress={() => setShowPassword(value => !value)}
              >
                <Text style={styles.link}>{showPassword ? 'Hide' : 'Show'}</Text>
              </Pressable>
            </View>

            <ErrorMessage message={error} />
            <Button label={busy ? 'Signing in…' : 'Sign in'} onPress={login} busy={busy} />
          </View>
        </View>
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

function Locations({ user, onOffice, onWfh, onLogout, onBack, signingOut }) {
  const [rows, setRows] = useState([]);
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    const controller = new AbortController();

    async function load() {
      const fields = encodeURIComponent(
        JSON.stringify(['name'])
      );
      const locations = [];
      const pageSize = 100;

      try {
        while (!controller.signal.aborted) {
          const data = await frappeRequest(
            '/api/resource/Attendance%20Location?fields=' + fields +
              '&order_by=name%20asc&limit_page_length=' + pageSize +
              '&limit_start=' + locations.length,
            { signal: controller.signal }
          );

          if (!Array.isArray(data?.data)) {
            throw new Error('GEXP returned an unexpected location list.');
          }

          locations.push(...data.data);
          if (data.data.length < pageSize) break;
        }

        if (!controller.signal.aborted) setRows(locations);
      } catch (failure) {
        if (controller.signal.aborted) return;

        setError(
          failure.status === 403
            ? 'Check your Read permission for Attendance Location in GEXP.'
            : failure.status === 401
              ? 'Your session expired. Sign in again.'
              : failure.status === 417
                ? 'The attendance location list could not be loaded.'
                : failure.message
        );
      } finally {
        if (!controller.signal.aborted) setBusy(false);
      }
    }

    load();
    return () => controller.abort();
  }, [attempt]);

  function retry() {
    setError('');
    setBusy(true);
    setAttempt(value => value + 1);
  }

  return (
    <View style={styles.centeredScreen}>
      <FlatList
        style={styles.column}
        contentContainerStyle={styles.page}
        data={rows}
        keyExtractor={item => item.name}
        ListHeaderComponent={
          <View style={styles.listHeader}>
            <View style={styles.toolbar}>
              <Brand />
              <Pressable accessibilityRole="button" onPress={onLogout} disabled={signingOut} style={styles.logout}>
                <Text style={styles.link}>{signingOut ? 'Signing out…' : 'Log out'}</Text>
              </Pressable>
            </View>
            <View style={styles.locationHero}>
              <Text accessibilityRole="header" style={styles.heading}>Where are you working?</Text>
              <Text style={[styles.intro, styles.heroIntro]}>Hi {user}, choose your office or Work from home. Your choice applies until you check out.</Text>
            </View>
            <ErrorMessage message={error} />
            {!!error && <Button label="Try again" onPress={retry} secondary />}
          </View>
        }
        ListEmptyComponent={(
          busy ? <ActivityIndicator color={colors.blue} /> :
            !error ? <Text style={styles.muted}>No attendance locations found.</Text> : null
        )}
        ListFooterComponent={
          <>
            <Button label="Work from home" onPress={onWfh} disabled={signingOut} />
            <Button label="View attendance dashboard" onPress={onBack} disabled={signingOut} secondary />
          </>
        }
        renderItem={({ item }) => (
          <Pressable
            accessibilityRole="button"
            disabled={signingOut}
            onPress={() => onOffice(item.name)}
            style={({ pressed }) => [styles.locationRow, pressed && styles.dimmed]}
          >
            <View style={styles.locationIcon}>
              <Text accessible={false} style={styles.locationIconText}>◎</Text>
            </View>
            <Text style={styles.locationId}>{item.name}</Text>
            <Text accessible={false} style={styles.arrow}>›</Text>
          </Pressable>
        )}
      />
    </View>
  );
}

const METHOD = '/api/method/attendance.mobile_checkin.';

function mobileCall(method, payload, csrfToken) {
  return frappeRequest(METHOD + method, payload === undefined ? {} : {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Frappe-CSRF-Token': csrfToken,
    },
    body: JSON.stringify(payload),
  }).then(data => {
    if (method === 'sign_out') return;
    if (method === 'logout_token') return data?.message || '';
    if (!data?.message?.employee_name) throw new Error('Unexpected attendance response.');
    return data.message;
  });
}

async function getDeviceId() {
  const id = Platform.OS === 'android'
    ? Application.getAndroidId()
    : Platform.OS === 'ios'
      ? await Application.getIosIdForVendorAsync()
      : null;
  if (!id) throw new Error('Open GEXP Attendance on an Android or iOS phone.');
  return `${Platform.OS}:${id}`;
}

function Dashboard({ user, onSignedOut }) {
  const [attendance, setAttendance] = useState(null);
  const [choosing, setChoosing] = useState(false);
  const preferFreshLocation = useRef(false);
  const [syncError, setSyncError] = useState('');
  const [calendarRevision, setCalendarRevision] = useState(0);
  const [draft, setDraft] = useState(null);
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState('');
  const [pulseNow, setPulseNow] = useState(Date.now);
  const operation = useRef(false);
  const csrf = useRef('');
  const revision = useRef(0);
  const lastSiteDay = useRef(null);
  const mounted = useRef(false);
  const syncing = useRef(false);

  function applyState(state) {
    if (state.csrf_token) csrf.current = state.csrf_token;
    const siteDay = String(state.site_now || '').slice(0, 10);
    if (lastSiteDay.current && lastSiteDay.current !== siteDay) {
      setChoosing(false);
      setDraft(null);
      setNotice('');
    }
    if (state.running) {
      setChoosing(false);
      setDraft(null);
    }
    lastSiteDay.current = siteDay;
    const receivedAt = Date.now();
    setAttendance({ ...state, receivedAt });
    setPulseNow(receivedAt);
  }

  async function refresh(showError = false) {
    if (operation.current || syncing.current) return;
    syncing.current = true;
    const request = ++revision.current;
    try {
      const state = await mobileCall('status');
      if (mounted.current && request === revision.current && !operation.current) {
        applyState(state);
        setSyncError('');
      }
    } catch (failure) {
      if (mounted.current && request === revision.current && !operation.current) {
       if (failure.status === 401 || failure.status === 403) {
  try {
    const data = await frappeRequest(
      '/api/method/frappe.auth.get_logged_user',
      { headers: { 'Cache-Control': 'no-cache' } }
    );

    if (!mounted.current || request !== revision.current || operation.current) return;

    if (data?.message === 'Guest') {
      onSignedOut();
    } else {
      setSyncError(failure.message);
    }
  } catch (sessionError) {
    if (!mounted.current || request !== revision.current || operation.current) return;

    if (sessionError.status === 401 || sessionError.status === 403) {
      onSignedOut();
    } else {
      setSyncError('Could not verify your session. Check your connection and try again.');
    }
  }
} else if (showError) {
          const missingLink = /link exactly one active employee/i.test(failure.message || '');
          const message = missingLink
            ? 'Ask HR or your ERP admin to link this login to your active Employee record. Then tap Refresh attendance.'
            : failure.message || 'Could not load attendance. Try again.';
          setSyncError(message);
          if (missingLink) Alert.alert('Employee account not linked', message);
        }
      }
    } finally {
      syncing.current = false;
    }
  }

  useEffect(() => {
    mounted.current = true;
    refresh(true);
    const poll = setInterval(() => { if (AppState.currentState === 'active') refresh(); }, 30000);
    const appState = AppState.addEventListener('change', value => {
      if (value === 'active') {
        setPulseNow(Date.now());
        refresh();
        setCalendarRevision(value => value + 1);
      }
    });
    return () => {
      mounted.current = false;
      revision.current++;
      clearInterval(poll);
      appState.remove();
    };
  }, []);

  useEffect(() => {
    const ticker = setInterval(() => setPulseNow(Date.now()), 1000);
    return () => clearInterval(ticker);
  }, []);

  const sinceSync = Math.max(0, pulseNow - (attendance?.receivedAt ?? pulseNow));
  const closed = !!attendance && (attendance.closed || sinceSync >= attendance.cutoff_in_ms);
  const running = !!attendance?.running && !closed;
  const siteClock = attendance?.site_now ? siteDateTime(attendance.site_now, sinceSync) : null;
  const today = siteClock?.toISOString().slice(0, 10);
  const mode = attendance?.mode;
  const office = attendance?.office;
  const elapsed = (attendance?.elapsed_ms ?? 0) + (attendance?.active_ms ?? 0)
    + (attendance?.running ? Math.min(sinceSync, attendance.cutoff_in_ms) : 0);

  async function run(label, action) {
    if (operation.current) return;
    operation.current = true;
    revision.current++;
    setBusy(label);
    setNotice('');
    try {
      await action();
    } catch (failure) {
      {
        const message = failure.message === 'Network request failed'
          ? 'Check your internet connection and try again.'
          : failure.message || 'Something went wrong. Try again.';
        const buttons = failure.openSettings ? [
          { text: 'Cancel', style: 'cancel' },
          { text: 'Open settings', onPress: () => Linking.openSettings().catch(() => {}) },
        ] : [{ text: 'OK' }];
        const title = label === 'Checking location…' ? 'Attendance punch could not be saved'
          : label === 'Locking location…' ? 'Could not lock location'
          : label === 'Signing out…' ? 'Could not sign out' : 'Could not prepare photo';
        Alert.alert(failure.title || title, message, buttons);
      }
    } finally {
      operation.current = false;
      setBusy('');
    }
  }

  function capture(target) {
    return run('Opening camera…', async () => {
      const permission = await ImagePicker.requestCameraPermissionsAsync();
      if (!permission.granted) {
        throw new Error('Allow camera access in phone settings.');
      }

      const result = await ImagePicker.launchCameraAsync({
        quality: 0.6,
        base64: false,
        exif: false,
        cameraType: ImagePicker.CameraType.front,
      });

      if (result.canceled) return;

      const asset = result.assets?.[0];
      if (!asset?.uri) throw new Error('No photo captured. Try again.');

      setBusy('Preparing photo…');

      const image = ImageManipulator.manipulate(asset.uri);
      const longestSide = Math.max(asset.width, asset.height);

      if (longestSide > 640) {
        image.resize(
          asset.width >= asset.height ? { width: 640 } : { height: 640 }
        );
      }

      const rendered = await image.renderAsync();
      const jpeg = await rendered.saveAsync({
        format: SaveFormat.JPEG,
        compress: 0.58,
        base64: true,
      });

      if (!jpeg.base64) throw new Error('Could not prepare photo. Retake it.');

      setDraft({
        ...target,
        photo: jpeg.base64,
        photoUri: jpeg.uri,
        requestId: Crypto.randomUUID(),
      });
    });
  }

  function choose(mode, office = null) {
    if (!attendance || !choosing || running || closed || operation.current) return;

    const place = mode === 'WFH' ? 'Work from home' : office;

    Alert.alert('Confirm work location', `Continue to check-in for ${place}?`, [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Continue',
        onPress: () => {
          const target = { mode, office, logType: 'IN' };

          if (attendance.photo_required !== false) {
            setChoosing(false);
            setDraft(target);
          } else {
            savePunch({ ...target, requestId: Crypto.randomUUID() });
          }
        },
      },
    ]);
  }

  function checkOut() {
    if (!running || !mode) return;

    savePunch({
      mode,
      office,
      logType: 'OUT',
      requestId: Crypto.randomUUID(),
    });
  }

  function savePunch(target) {
    return run('Checking location…', async () => {
      const [position, deviceId] = await Promise.all([
        getCurrentPosition(preferFreshLocation.current),
        getDeviceId(),
      ]);

      setBusy('Saving punch…');
      const { latitude, longitude, accuracy } = position.coords;

      const state = await mobileCall('punch', {
        log_type: target.logType,
        mode: target.mode,
        office: target.office,
        request_id: target.requestId,
        device_id: deviceId,
        latitude,
        longitude,
        accuracy,
        ...(target.photo ? { photo: target.photo } : {}),
      }, csrf.current).catch(failure => {
        if (failure.title === 'Outside office radius' || failure.title === 'Outside WFH radius') {
          preferFreshLocation.current = true;
        }

        throw failure;
      });

      preferFreshLocation.current = false;
      applyState(state);
      setCalendarRevision(value => value + 1);
      setChoosing(false);
      setDraft(null);
      setNotice(target.logType === 'IN' ? 'Check-in saved to ERP.' : 'Check-out saved to ERP.');
    });
  }
  
  function logout() {
    return run('Signing out…', async () => {
      const token = csrf.current || await mobileCall('logout_token');
      if (token) await mobileCall('sign_out', {}, token);
      onSignedOut();
    });
  }

  const savingPunch = busy === 'Checking location…' || busy === 'Saving punch…';

  if (choosing && attendance && !running && !closed) {
    return (
      <Locations
        user={attendance.employee_name}
        onOffice={location => choose('Office', location)}
        onWfh={() => choose('WFH')}
        onBack={() => setChoosing(false)}
        onLogout={logout}
        signingOut={!!busy}
      />
    );
  }

  if (draft && !running && !closed) {
    const preparing = busy === 'Opening camera…' || busy === 'Preparing photo…';
    return (
      <ScrollView contentContainerStyle={[styles.page, styles.dashboardPage]}>
        <View style={styles.column}>
          <Brand />
          <Text accessibilityRole="header" style={styles.heading}>Check-in photo</Text>
          <Text style={styles.intro}>{draft.office || 'Work from home'}</Text>
          <View style={styles.card}>
            {draft.photoUri && (
              <Image
                accessibilityLabel="Check-in photo preview"
                source={{ uri: draft.photoUri }}
                resizeMode="contain"
                style={styles.preview}
              />
            )}
            {draft.photo && (
              <Button
                label={savingPunch ? busy : 'Check in with photo'}
                onPress={() => savePunch(draft)}
                busy={savingPunch}
                disabled={!!busy || closed}
              />
            )}
            <Button
              label={preparing ? busy : draft.photo ? 'Retake photo' : 'Take photo'}
              onPress={() => capture(draft)}
              busy={preparing}
              disabled={!!busy || closed}
              secondary={!!draft.photo}
            />
            <Button
              label="Back to attendance"
              onPress={() => { setDraft(null); }}
              disabled={!!busy}
              secondary
            />
          </View>
        </View>
      </ScrollView>
    );
  }

  return (
    <ScrollView contentContainerStyle={[styles.page, styles.dashboardPage]}>
      <View style={styles.column}>
        <View style={styles.toolbar}>
          <Brand />
          <Pressable
            accessibilityRole="button"
            onPress={logout}
            disabled={!!busy}
            style={styles.logout}
          >
            <Text style={styles.link}>{busy === 'Signing out…' ? 'Signing out…' : 'Log out'}</Text>
          </Pressable>
        </View>
        <Text accessibilityRole="header" style={styles.heading}>Today’s attendance</Text>
        <Text style={styles.intro}>{attendance?.employee_name || user}</Text>
        {siteClock && (
          <View style={styles.dateBar}>
            <Text style={styles.dateLabel}>{formatSiteDate(siteClock, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' })}</Text>
            <Text style={styles.siteTime}>{siteClock.toLocaleTimeString('en-GB', { timeZone: 'UTC', hour: '2-digit', minute: '2-digit', second: '2-digit' })}</Text>
          </View>
        )}

        <View style={[styles.card, styles.dashboardCard]}>
          <Text accessibilityLiveRegion="polite" style={[styles.status, running && styles.statusActive]}>
            {closed ? 'Attendance closed' : running ? 'Checked in' : attendance?.last_out ? 'Checked out' : attendance ? 'Ready to check in' : syncError ? 'Attendance unavailable' : 'Syncing attendance'}
          </Text>
          <View style={styles.clockFrame}>
            <View style={[styles.clock, running && styles.clockActive]}>
              <Text style={styles.digits} numberOfLines={1} adjustsFontSizeToFit>
                {formatDuration(elapsed)}
              </Text>
              <Text style={styles.muted}>Worked today</Text>
            </View>
          </View>
          <View style={styles.metrics}>
            <Metric label="Last check-in" value={attendance?.last_in || '—'} />
            <Metric label="Last check-out" value={attendance?.last_out || '—'} />
          </View>
          {running && !!mode && (
            <View style={styles.lockedPlace}>
              <Text style={styles.lockedLabel}>CHECK-IN LOCATION</Text>
              <Text style={styles.lockedName}>{mode === 'WFH' ? 'Work from home' : office}</Text>
            </View>
          )}
        </View>

        <ErrorMessage message={syncError} />
        {!!notice && <Text accessibilityLiveRegion="polite" style={styles.success}>{notice}</Text>}

        {!attendance && !syncError && <ActivityIndicator style={styles.loading} color={colors.blue} />}
        {!attendance && !!syncError && <Button label="Refresh attendance" onPress={() => refresh(true)} />}

        {attendance && !closed && (
          running ? (
            <Button
              label={savingPunch ? busy : 'Check out'}
              onPress={checkOut}
              busy={savingPunch}
              disabled={!!busy || !mode}
            />
          ) : (
            <Button
              label="Check in"
              onPress={() => setChoosing(true)}
              disabled={!!busy}
            />
          )
        )}
        {today && <AttendanceCalendar today={today} refreshKey={calendarRevision} />}
      </View>
    </ScrollView>
  );
}

const CALENDAR_STATUS = {
  complete: { label: 'Complete', background: '#E5EDFF', ink: '#214CBE' },
  incomplete: { label: 'Incomplete', background: '#FFF0D9', ink: '#914600' },
  absent: { label: 'Absent', background: '#FDE8EA', ink: '#A32C40' },
  pending: { label: 'No punches yet', background: '#EEF2F8', ink: '#50617E' },
  future: { label: 'Future date', background: '#F5F7FB', ink: '#64728A' },
};

const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

function siteDateTime(siteNow, elapsed) {
  return new Date(Date.parse(siteNow + 'Z') + elapsed);
}

function formatSiteDate(date, options) {
  return date.toLocaleDateString('en-GB', { ...options, timeZone: 'UTC' });
}

function calendarDate(key) {
  return new Date(key + 'T00:00:00Z');
}

const AttendanceCalendar = memo(function AttendanceCalendar({ today, refreshKey }) {
  const [monthChoice, setMonthChoice] = useState(null);
  const [dayChoice, setDayChoice] = useState(null);
  const [response, setResponse] = useState(null);
  const [failure, setFailure] = useState(null);
  const [retry, setRetry] = useState(0);
  const thisMonth = today.slice(0, 7);
  const month = monthChoice || thisMonth;
  const current = response?.month === month ? response : null;
  // Keep the last successful result during a refresh of the same month.
  const error = failure?.month === month ? failure.message : '';
  const selected = dayChoice?.startsWith(month + '-')
    ? dayChoice
    : month === thisMonth ? today : month + '-01';
  const first = calendarDate(month + '-01');
  const year = first.getUTCFullYear();
  const monthIndex = first.getUTCMonth();
  const days = new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate();
  const leading = (first.getUTCDay() + 6) % 7;
  const cells = Math.ceil((leading + days) / 7) * 7;

  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      try {
        const result = await frappeRequest(
          METHOD + 'calendar_month?month=' + encodeURIComponent(month),
          { signal: controller.signal },
        );
        if (result?.message?.month !== month || !result.message.days) {
          throw new Error('ERP returned an unexpected calendar response.');
        }
        if (!controller.signal.aborted) {
          setResponse(result.message);
          setFailure(null);
        }
      } catch (issue) {
        if (!controller.signal.aborted) {
          setFailure({ month, message: issue.message || 'Could not load the calendar.' });
        }
      }
    }
    load();
    return () => controller.abort();
  }, [month, today, retry, refreshKey]);

  function shiftMonth(amount) {
    const key = new Date(Date.UTC(year, monthIndex + amount, 1)).toISOString().slice(0, 7);
    setMonthChoice(key === thisMonth ? null : key);
    setDayChoice(null);
  }

  function dayStatus(key) {
    return current?.days[key]?.status || (key > today ? 'future' : key === today ? 'pending' : 'absent');
  }

  const detail = current?.days[selected];
  const detailStatus = CALENDAR_STATUS[dayStatus(selected)];

  return (
    <View style={[styles.card, styles.calendarCard]}>
      <Text accessibilityRole="header" style={styles.sectionHeading}>Attendance history</Text>
      <View style={styles.monthBar}>
        <Pressable accessibilityRole="button" accessibilityLabel="Previous month" onPress={() => shiftMonth(-1)} style={styles.monthButton}>
          <Text style={styles.monthArrow}>‹</Text>
        </Pressable>
        <Text style={styles.monthTitle}>{formatSiteDate(first, { month: 'long', year: 'numeric' })}</Text>
        <Pressable accessibilityRole="button" accessibilityLabel="Next month" accessibilityState={{ disabled: month >= thisMonth }} disabled={month >= thisMonth} onPress={() => shiftMonth(1)} style={[styles.monthButton, month >= thisMonth && styles.dimmed]}>
          <Text style={styles.monthArrow}>›</Text>
        </Pressable>
      </View>
      {!!error && (
        <>
          <ErrorMessage message={error} />
          <Button label="Retry calendar" onPress={() => { setFailure(null); setRetry(value => value + 1); }} secondary />
        </>
      )}
      {!current && !error && <ActivityIndicator style={styles.loading} color={colors.blue} />}
      {current && (
        <>
          <View style={styles.calendarGrid}>
            {WEEKDAYS.map(day => (
              <View key={day} style={styles.daySlot}><Text style={styles.weekday}>{day}</Text></View>
            ))}
            {Array.from({ length: cells }, (_, index) => {
              const day = index - leading + 1;
              if (day < 1 || day > days) return <View key={'blank-' + index} style={styles.daySlot} />;
              const key = month + '-' + String(day).padStart(2, '0');
              const status = CALENDAR_STATUS[dayStatus(key)];
              return (
                <View key={key} style={styles.daySlot}>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={formatSiteDate(calendarDate(key), { day: 'numeric', month: 'long' }) + ', ' + status.label}
                    accessibilityState={{ selected: selected === key }}
                    onPress={() => setDayChoice(key)}
                    style={[styles.dayTile, { backgroundColor: status.background }, selected === key && styles.selectedDay]}
                  >
                    <Text style={[styles.dayNumber, { color: status.ink }]}>{day}</Text>
                    {key === today && <View style={styles.todayDot} />}
                  </Pressable>
                </View>
              );
            })}
          </View>
          <View style={styles.legend}>
            {['complete', 'incomplete', 'absent'].map(key => (
              <View key={key} style={styles.legendItem}>
                <View style={[styles.legendDot, { backgroundColor: CALENDAR_STATUS[key].ink }]} />
                <Text style={styles.legendLabel}>{CALENDAR_STATUS[key].label}</Text>
              </View>
            ))}
          </View>
          <View style={styles.dayDetail}>
            <View style={styles.detailHeader}>
              <Text style={styles.detailDate}>{formatSiteDate(calendarDate(selected), { weekday: 'short', day: 'numeric', month: 'short' })}</Text>
              <Text style={[styles.detailStatus, { backgroundColor: detailStatus.background, color: detailStatus.ink }]}>{detailStatus.label}</Text>
            </View>
            <View style={styles.metrics}>
              <Metric label="First IN" value={detail?.first_in || '—'} />
              <Metric label="Last OUT" value={detail?.last_out || '—'} />
            </View>
          </View>
          <Text style={styles.calendarNote}>Select a date to view its first check-in and last check-out.</Text>
        </>
      )}
    </View>
  );
});

function Metric({ label, value }) {
  return (
    <View style={styles.metric}>
      <Text style={styles.muted}>{label}</Text>
      <Text style={styles.metricValue}>{value}</Text>
    </View>
  );
}

export default function App() {
  const [user, setUser] = useState(null);
  const [checkingSession, setCheckingSession] = useState(true);
  const [sessionError, setSessionError] = useState('');
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let active = true;

    async function restoreLogin() {
      try {
        const data = await frappeRequest('/api/method/frappe.auth.get_logged_user', {
          headers: { 'Cache-Control': 'no-cache' },
        });

        const account = data?.message;
        if (typeof account !== 'string' || !account) {
          throw new Error('GEXP returned an unexpected response.');
        }

        if (active) setUser(account === 'Guest' ? null : account);
      } catch (error) {
        if (!active) return;

        if (error.status === 401 || error.status === 403) {
          setUser(null);
        } else {
          setSessionError('Could not connect to GEXP. Check your internet and tap Retry.');
        }
      } finally {
        if (active) setCheckingSession(false);
      }
    }

    restoreLogin();

    return () => { active = false; };
  }, [attempt]);

  function retrySession() {
    setSessionError('');
    setCheckingSession(true);
    setAttempt(value => value + 1);
  }

  return (
    <View style={styles.app}>
      <StatusBar barStyle="dark-content" />
      {checkingSession ? (
        <View style={styles.page}>
          <ActivityIndicator color={colors.blue} />
        </View>
      ) : sessionError ? (
        <View style={styles.page}>
          <ErrorMessage message={sessionError} />
          <Button label="Retry" onPress={retrySession} />
        </View>
      ) : user ? (
        <Dashboard user={user} onSignedOut={() => setUser(null)} />
      ) : (
        <Login onLogin={setUser} />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  app: { flex: 1, backgroundColor: colors.background },
  fill: { flex: 1 },
  page: {
    paddingHorizontal: 22,
    paddingTop: 64,
    paddingBottom: 36,
  },
  loginPage: {
    flexGrow: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  dashboardPage: { alignItems: 'center' },
  centeredScreen: { flex: 1, alignItems: 'center' },
  column: { width: '100%', maxWidth: 460 },

  loginHero: { padding: 24, borderRadius: 26, backgroundColor: '#DFE9FF', marginBottom: 18 },
  heroTitle: { color: colors.ink, fontSize: 32, fontWeight: '800', letterSpacing: -0.8, marginBottom: 8 },
  heroBody: { color: colors.muted, fontSize: 15, lineHeight: 22 },
  locationHero: { backgroundColor: '#DFE9FF', borderRadius: 22, padding: 18, marginBottom: 16 },
  heroIntro: { marginBottom: 0 },
  lockedPlace: { borderRadius: 14, backgroundColor: colors.paleBlue, padding: 14, marginTop: 14 },
  lockedLabel: { color: colors.blue, fontSize: 11, fontWeight: '800', letterSpacing: 0.6 },
  lockedName: { color: colors.ink, fontSize: 16, fontWeight: '700', marginTop: 4 },
  brandRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    marginBottom: 22,
  },
  brandMark: {
    width: 40,
    height: 40,
    borderRadius: 13,
    backgroundColor: colors.blue,
    alignItems: 'center',
    justifyContent: 'center',
  },
  brandMarkText: { color: colors.white, fontSize: 21, fontWeight: '800' },
  brandText: { color: colors.ink, fontSize: 15, fontWeight: '800' },
  heading: {
    color: colors.ink,
    fontSize: 34,
    fontWeight: '800',
    letterSpacing: -0.8,
    marginBottom: 7,
  },
  intro: { color: colors.muted, fontSize: 15, lineHeight: 22, marginBottom: 20 },
  muted: { color: colors.muted, fontSize: 14, lineHeight: 20 },
  card: {
    padding: 20,
    borderRadius: 24,
    backgroundColor: colors.white,
    borderWidth: 1,
    borderColor: colors.border,
  },

  label: { color: colors.ink, fontSize: 14, fontWeight: '700', marginBottom: 8 },
  passwordLabel: { marginTop: 16 },
  input: {
    minHeight: 52,
    borderRadius: 13,
    paddingHorizontal: 14,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.background,
    color: colors.ink,
    fontSize: 16,
  },
  passwordRow: {
    flexDirection: 'row',
    alignItems: 'center',
    borderRadius: 13,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.background,
  },
  passwordInput: {
    flex: 1,
    minHeight: 52,
    paddingHorizontal: 14,
    color: colors.ink,
    fontSize: 16,
  },
  passwordToggle: { padding: 14 },
  link: { color: colors.blue, fontSize: 15, fontWeight: '700' },

  button: {
    minHeight: 54,
    marginTop: 12,
    paddingHorizontal: 12,
    paddingVertical: 12,
    borderRadius: 14,
    backgroundColor: colors.blue,
    borderWidth: 1,
    borderColor: colors.blue,
    flexDirection: 'row',
    gap: 9,
    alignItems: 'center',
    justifyContent: 'center',
  },
  buttonSecondary: { backgroundColor: colors.paleBlue, borderColor: colors.border },
  buttonText: {
    flexShrink: 1,
    color: colors.white,
    fontSize: 16,
    fontWeight: '800',
    textAlign: 'center',
  },
  buttonTextSecondary: { color: colors.blue },
  dimmed: { opacity: 0.62 },
  errorBox: {
    backgroundColor: colors.paleRed,
    borderRadius: 12,
    padding: 12,
    marginTop: 12,
  },
  errorText: { color: colors.red, fontSize: 14, lineHeight: 21 },

  listHeader: { marginBottom: 4 },
  locationRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    minHeight: 72,
    padding: 14,
    marginBottom: 10,
    borderRadius: 18,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.white,
  },
  locationIcon: {
    width: 42,
    height: 42,
    borderRadius: 13,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.paleBlue,
  },
  locationIconText: { color: colors.blue, fontSize: 23, fontWeight: '700' },
  locationId: { flex: 1, color: colors.ink, fontSize: 17, fontWeight: '700' },
  arrow: { color: colors.blue, fontSize: 26 },
  back: { alignSelf: 'flex-start', paddingVertical: 10, marginBottom: 7 },

  toolbar: { flexDirection: 'row', alignItems: 'flex-start', justifyContent: 'space-between', gap: 8 },
  logout: { backgroundColor: colors.paleBlue, borderRadius: 12, paddingHorizontal: 12, paddingVertical: 11 },
  loading: { marginTop: 20 },
  dateBar: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 8, borderRadius: 14, backgroundColor: '#E7EEFF', paddingHorizontal: 14, paddingVertical: 11, marginBottom: 12 },
  dateLabel: { color: colors.ink, fontSize: 14, fontWeight: '700' },
  siteTime: { color: colors.blue, fontWeight: '800', fontVariant: ['tabular-nums'] },
  dashboardCard: { paddingTop: 22, borderTopWidth: 3, borderTopColor: colors.blue },
  calendarCard: { marginTop: 22, padding: 15 },
  sectionHeading: { color: colors.ink, fontSize: 22, fontWeight: '800', letterSpacing: -0.4 },
  monthBar: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginVertical: 12 },
  monthTitle: { flex: 1, textAlign: 'center', color: colors.ink, fontWeight: '800', fontSize: 16 },
  monthButton: { minWidth: 44, minHeight: 44, backgroundColor: colors.paleBlue, borderRadius: 12, alignItems: 'center', justifyContent: 'center' },
  monthArrow: { color: colors.blue, fontSize: 26, fontWeight: '700', lineHeight: 30 },
  calendarGrid: { flexDirection: 'row', flexWrap: 'wrap' },
  daySlot: { width: '14.285%', padding: 2 },
  weekday: { textAlign: 'center', color: colors.muted, fontSize: 10, fontWeight: '700', marginBottom: 4 },
  dayTile: { minHeight: 36, alignItems: 'center', justifyContent: 'center', borderRadius: 9, borderWidth: 1.5, borderColor: 'transparent' },
  selectedDay: { borderColor: colors.blue },
  dayNumber: { fontSize: 13, fontWeight: '800', fontVariant: ['tabular-nums'] },
  todayDot: { position: 'absolute', bottom: 3, width: 4, height: 4, borderRadius: 2, backgroundColor: colors.blue },
  legend: { flexDirection: 'row', flexWrap: 'wrap', gap: 10, marginVertical: 14 },
  legendItem: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  legendDot: { height: 7, width: 7, borderRadius: 4 },
  legendLabel: { color: colors.muted, fontSize: 11 },
  dayDetail: { borderTopWidth: 1, borderColor: colors.border, paddingTop: 12 },
  detailHeader: { flexDirection: 'row', flexWrap: 'wrap', gap: 5, justifyContent: 'space-between', alignItems: 'center', marginBottom: 9 },
  detailDate: { color: colors.ink, fontWeight: '800', fontSize: 14 },
  detailStatus: { paddingHorizontal: 8, paddingVertical: 5, borderRadius: 7, fontSize: 10, fontWeight: '800' },
  calendarNote: { color: colors.muted, fontSize: 11, lineHeight: 15, marginTop: 4 },
  photoCard: { marginTop: 14 },
  photoHeading: { fontSize: 20, fontWeight: '800', color: colors.ink, marginBottom: 5 },
  preview: { width: '100%', height: 230, borderRadius: 16, backgroundColor: colors.paleBlue, marginTop: 12 },
  success: { color: colors.green, backgroundColor: colors.paleGreen, marginTop: 12, borderRadius: 12, padding: 12, fontWeight: '700' },
  status: {
    alignSelf: 'center',
    backgroundColor: colors.paleBlue,
    color: colors.blue,
    borderRadius: 24,
    paddingVertical: 8,
    paddingHorizontal: 14,
    fontSize: 13,
    fontWeight: '800',
    textAlign: 'center',
  },
  statusActive: { backgroundColor: colors.paleGreen, color: colors.green },
  clockFrame: {
    width: 182,
    height: 182,
    alignSelf: 'center',
    marginVertical: 24,
  },
  clock: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 91,
    borderWidth: 2,
    borderColor: '#CFDBFA',
    backgroundColor: colors.paleBlue,
    paddingHorizontal: 12,
  },
  clockActive: { borderColor: '#75CDB0', backgroundColor: colors.paleGreen },
  digits: {
    color: colors.ink,
    fontSize: 33,
    fontWeight: '800',
    fontVariant: ['tabular-nums'],
    marginBottom: 4,
  },
  metrics: { flexDirection: 'row', gap: 10, marginBottom: 6 },
  metric: {
    flex: 1,
    backgroundColor: colors.background,
    borderRadius: 14,
    padding: 12,
  },
  metricValue: { color: colors.ink, fontSize: 17, fontWeight: '800', marginTop: 4 },
  note: { color: colors.muted, fontSize: 12, marginTop: 16, textAlign: 'center' },
});