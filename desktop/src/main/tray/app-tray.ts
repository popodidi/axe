/**
 * The menu bar item itself: an Electron `Tray` with the Template icon for
 * how things stand, rebuilt from `trayMenu` on every change. An update
 * to download or install adds a badge beside the icon (its title, `•`);
 * unread notifications put their count there (Settings: Dock & menu bar
 * unread count).
 */
import { Menu, Tray, nativeImage, type NativeImage } from "electron";
import { updateBadge } from "../../shared/updates";
import { trayPngs } from "./tray-icon";
import { trayLook, trayMenu, trayUnreadCount, type TrayActions, type TrayLook, type TrayModel } from "./tray-menu";

function icon(look: TrayLook): NativeImage {
  const { x1, x2 } = trayPngs(look);
  const img = nativeImage.createFromBuffer(x1, { scaleFactor: 1 });
  img.addRepresentation({ scaleFactor: 2, dataURL: `data:image/png;base64,${x2.toString("base64")}` });
  img.setTemplateImage(true);
  return img;
}

export class AppTray {
  private readonly tray: Tray;
  private readonly icons = new Map<TrayLook, NativeImage>();
  private look: TrayLook | null = null;
  private menu: Menu | null = null;
  private badge = false;
  private title = "";

  constructor(private readonly actions: TrayActions) {
    this.tray = new Tray(this.icon("offline"));
  }

  private icon(look: TrayLook) {
    let img = this.icons.get(look);
    if (!img) this.icons.set(look, (img = icon(look)));
    return img;
  }

  update(m: TrayModel) {
    const look = trayLook(m);
    if (look !== this.look) {
      this.tray.setImage(this.icon(look));
      this.look = look;
    }
    const badge = updateBadge(m.update);
    const unread = trayUnreadCount(m);
    const count = unread > 0 ? String(unread) : "";
    const title = [count, badge ? "•" : ""].filter(Boolean).join(" ");
    if (title !== this.title) {
      this.tray.setTitle(title);
      this.title = title;
    }
    this.badge = badge;
    const p = m.profiles.find((x) => x.id === m.activation.activeId);
    this.tray.setToolTip(p ? `Axe OS — ${p.name}` : "Axe OS");
    this.menu = Menu.buildFromTemplate(trayMenu(m, this.actions));
    this.tray.setContextMenu(this.menu);
  }

  /** Whether the update badge shows (the end-to-end checks read it). */
  get badged() {
    return this.badge;
  }

  /** The current tray title (count and/or update dot; end-to-end checks read it). */
  get currentTitle() {
    return this.title;
  }

  /** The menu as shown (the macOS end-to-end check reads and clicks it). */
  items() {
    const walk = (items: Electron.MenuItem[]): { id: string; label: string; enabled: boolean; checked: boolean }[] =>
      items.flatMap((i) => [{ id: i.id, label: i.label, enabled: i.enabled, checked: i.checked }, ...(i.submenu ? walk(i.submenu.items) : [])]);
    return this.menu ? walk(this.menu.items) : [];
  }

  click(id: string) {
    const item = this.menu?.getMenuItemById(id);
    if (!item?.enabled) return false;
    item.click();
    return true;
  }

  destroy() {
    this.tray.destroy();
  }
}
