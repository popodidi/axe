/**
 * Photos, the camera and files, by the systems' own pickers. They run outside
 * the app and hand over only what was chosen, so Axe never asks for the photo
 * library. Only the camera needs a permission.
 */
import * as Picker from "expo-image-picker";
import { File } from "expo-file-system";
import { Alert, Platform } from "react-native";
import { hasCamera, nameOf } from "../modules/attach";
import type { Picked } from "./attachments";
import type { Store } from "./writing";

export type Source = "photos" | "camera" | "files";
/** `settings`: the phone's settings help. */
export type PickNote = { text: string; settings?: boolean };

export const NO_CAMERA_RIGHT = "Axe may not use the camera. Allow it in Settings. Photos and files still work.";
export const NO_CAMERA = "This phone has no camera Axe can use. Photos and files still work.";
export const NOT_PICKED = "That could not be read. Try again, or choose another one.";
/** An iPhone gives out what another device copied for some minutes only. */
export const NOT_PASTED = "That could not be pasted. Copy it again, then paste it.";

// Android's picker keeps the real name to itself and gives a number, its camera an id.
const photo = (a: Picker.ImagePickerAsset): Picked => ({ uri: a.uri, name: a.fileName?.replace(/^(\d+|[\da-f]{8}-[\da-f-]{27})(?=\.|$)/i, "photo"), mime: a.mimeType, photo: true, temp: true });

/** Android asks without a reason; an iPhone shows the app's own beside its question. */
const explain = () =>
  new Promise<boolean>((done) =>
    Alert.alert(
      "Take a picture",
      "Axe needs the camera to take a picture for your message. It is used only while you take one.",
      [
        { text: "Not now", style: "cancel", onPress: () => done(false) },
        { text: "Continue", onPress: () => done(true) },
      ],
      { cancelable: true, onDismiss: () => done(false) },
    ),
  );

/** True, false, or null: the person said not now. */
async function allowed(): Promise<boolean | null> {
  const now = await Picker.getCameraPermissionsAsync();
  if (now.granted) return true;
  // Once refused for good, no question comes any more.
  if (now.status === "denied" && !now.canAskAgain) return false;
  if (Platform.OS === "android" && !(await explain())) return null;
  return (await Picker.requestCameraPermissionsAsync()).granted;
}

/** What was chosen, up to `room` of it; nothing when the person went back. */
export async function pick(from: Source, room: number): Promise<{ picked: Picked[]; note?: PickNote }> {
  try {
    if (from === "files") {
      const r = await File.pickFileAsync({ multipleFiles: true });
      // iOS hands over copies.
      const chosen = r.canceled ? [] : r.result;
      return { picked: await Promise.all(chosen.map(async (f) => ({ uri: f.uri, name: await nameOf(f), mime: f.type, temp: Platform.OS === "ios" }))) };
    }
    if (from === "camera") {
      if (!(await hasCamera())) return { picked: [], note: { text: NO_CAMERA } };
      const may = await allowed();
      if (!may) return { picked: [], note: may === null ? undefined : { text: NO_CAMERA_RIGHT, settings: true } };
    }
    const r =
      from === "camera"
        ? await Picker.launchCameraAsync({ mediaTypes: "images", quality: 1 })
        : await Picker.launchImageLibraryAsync({
            mediaTypes: "images",
            quality: 1,
            allowsMultipleSelection: room > 1,
            selectionLimit: room,
            orderedSelection: true,
            // An iPhone turns its HEIC into JPEG itself.
            preferredAssetRepresentationMode: Picker.UIImagePickerPreferredAssetRepresentationMode.Compatible,
          });
    return { picked: r.canceled ? [] : r.assets.map(photo) };
  } catch {
    return { picked: [], note: { text: NOT_PICKED } };
  }
}

const PICKING = "axe.picking";

/** Android may end the app behind its camera or picker: which box the answer is for, until it is there. */
export async function pickFor(store: Store, box: string | number, from: Source, room: number) {
  store.write(PICKING, JSON.stringify(box));
  const r = await pick(from, room);
  store.write(PICKING, "");
  return r;
}

/** The answer that came while the app was gone, once. */
export async function leftOver(store: Store): Promise<{ box: string | number; picked: Picked[] } | null> {
  const box = store.read(PICKING);
  if (!box) return null;
  store.write(PICKING, "");
  const r = Platform.OS === "android" ? await Picker.getPendingResultAsync().catch(() => null) : null;
  return r && "assets" in r && r.assets?.length ? { box: JSON.parse(box) as string | number, picked: r.assets.map(photo) } : null;
}
