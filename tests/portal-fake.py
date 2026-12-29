# 给测试用的假选择服务，用另一套现成的 D-Bus 库写，这样能查出自己写的收发对不对。
# 用法：portal-fake.py 版本 回应码 [路径…]
import sys
from gi.repository import Gio, GLib
version, code, paths = int(sys.argv[1]), int(sys.argv[2]), sys.argv[3:]
XML = '''<node><interface name="org.freedesktop.portal.FileChooser">
<method name="OpenFile"><arg type="s" direction="in"/><arg type="s" direction="in"/><arg type="a{sv}" direction="in"/><arg type="o" direction="out"/></method>
<property name="version" type="u" access="read"/></interface></node>'''
def on_call(bus, sender, path, iface, method, args, inv):
    parent, title, options = args.unpack()
    print('CALL', title, sorted(options.items()), flush=True)
    handle = f"/org/freedesktop/portal/desktop/request/{sender[1:].replace('.', '_')}/{options['handle_token']}"
    results = {'uris': GLib.Variant('as', [GLib.filename_to_uri(p, None) for p in paths]), 'choices': GLib.Variant('a(ss)', [('甲', '乙')]), 'n': GLib.Variant('t', 7)}
    # 故意先回结果再回方法调用：真的服务也可能这么快。
    bus.emit_signal(sender, handle, 'org.freedesktop.portal.Request', 'Response', GLib.Variant('(ua{sv})', (code, results)))
    inv.return_value(GLib.Variant('(o)', (handle,)))
def on_bus(bus, name):
    bus.register_object('/org/freedesktop/portal/desktop', Gio.DBusNodeInfo.new_for_xml(XML).interfaces[0], on_call, lambda *a: GLib.Variant('u', version), None)
Gio.bus_own_name(Gio.BusType.SESSION, 'org.freedesktop.portal.Desktop', Gio.BusNameOwnerFlags.NONE, on_bus, lambda *a: print('READY', flush=True), None)
GLib.MainLoop().run()
