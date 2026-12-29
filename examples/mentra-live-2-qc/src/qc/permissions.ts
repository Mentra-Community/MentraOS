import {PermissionsAndroid, Platform, type Permission} from 'react-native';

/** What QC needs from Android: Bluetooth to unpair, scan and pair, nearby Wi-Fi and location for the update over
 * the glasses' hotspot, and the microphone, which Android requires to read a video's sound samples (Video sound). Asked once at launch, so nothing asks during a run. Returns the ones refused. Without Bluetooth the phone can't even read its own bonds. */
export async function requestPermissions(): Promise<string[]> {
  if (Platform.OS !== 'android') return [];
  const permissions: Permission[] = [PermissionsAndroid.PERMISSIONS.ACCESS_FINE_LOCATION, PermissionsAndroid.PERMISSIONS.RECORD_AUDIO];
  if (Number(Platform.Version) >= 31) {
    permissions.push(PermissionsAndroid.PERMISSIONS.BLUETOOTH_SCAN, PermissionsAndroid.PERMISSIONS.BLUETOOTH_CONNECT);
  }
  if (Number(Platform.Version) >= 33) {
    permissions.push(PermissionsAndroid.PERMISSIONS.NEARBY_WIFI_DEVICES, PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS);
  }
  const results = await PermissionsAndroid.requestMultiple(permissions);
  return permissions.filter(p => results[p] !== PermissionsAndroid.RESULTS.GRANTED).map(p => p.split('.').pop() ?? p);
}

