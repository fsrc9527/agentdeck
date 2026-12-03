using System;
using System.Collections.Generic;
using System.Linq;
using System.Threading;
using System.Windows.Automation;
using System.Runtime.InteropServices;

public static class NativeWindowProof {
    [StructLayout(LayoutKind.Sequential)] private struct Point { public int X, Y; }
    [StructLayout(LayoutKind.Sequential)] private struct KeyData { public ushort Vk, Scan; public uint Flags, Time; public IntPtr Extra; }
    [StructLayout(LayoutKind.Sequential)] private struct MouseData { public int X, Y; public uint Data, Flags, Time; public IntPtr Extra; }
    [StructLayout(LayoutKind.Explicit)] private struct InputData {
        [FieldOffset(0)] public KeyData Key;
        [FieldOffset(0)] public MouseData Mouse;
    }
    [StructLayout(LayoutKind.Sequential)] private struct Input { public uint Type; public InputData Data; }
    [DllImport("user32.dll")] private static extern uint SendInput(uint count, Input[] inputs, int size);
    [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] private static extern IntPtr GetAncestor(IntPtr window, uint flag);
    [DllImport("user32.dll")] private static extern bool IsChild(IntPtr parent, IntPtr child);
    private delegate bool ChildCallback(IntPtr child, IntPtr parameter);
    [DllImport("user32.dll")] private static extern bool EnumChildWindows(IntPtr parent, ChildCallback callback, IntPtr parameter);
    [DllImport("user32.dll")] private static extern IntPtr WindowFromPoint(Point point);
    [DllImport("user32.dll")] private static extern bool GetCursorPos(out Point point);
    [DllImport("user32.dll")] private static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr window, IntPtr process);
    [DllImport("user32.dll")] private static extern IntPtr GetKeyboardLayout(uint thread);
    [DllImport("user32.dll")] private static extern int GetKeyboardLayoutList(int count, [Out] IntPtr[] list);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] private static extern bool PostMessage(IntPtr window, uint message, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll")] private static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);

    public static void UsePhysicalCoordinates() {
        if (SetThreadDpiAwarenessContext(new IntPtr(-4)) == IntPtr.Zero) throw new Exception("DPI context unavailable");
    }

    public sealed class Result {
        public bool Clicked { get; set; }
        public bool Keyboard { get; set; }
        public bool Ime { get; set; }
        public bool EditorRestored { get; set; }
        public bool LayoutRestored { get; set; }
        public int Editors { get; set; }
        public int EmptyEditors { get; set; }
        public int HitEditors { get; set; }
        public string Reason { get; set; }
    }

    private static void Send(params Input[] inputs) {
        if (SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(Input))) != inputs.Length)
            throw new Exception("Windows rejected native input");
    }
    private static Input Key(ushort vk, bool released) {
        return new Input { Type=1, Data=new InputData { Key=new KeyData { Vk=vk, Flags=released ? 2u : 0u } } };
    }
    private static void Press(ushort vk) { Send(Key(vk,false),Key(vk,true)); }
    private static void EndOfEditor() { Send(Key(0x11,false),Key(0x23,false),Key(0x23,true),Key(0x11,true)); }
    private static IntPtr Handle(string id) { return new IntPtr(Convert.ToInt64(id,16)); }
    private static bool IsChinese(IntPtr layout) { return (layout.ToInt64() & 0xffff) == 0x0804; }

    public static void SwitchDesktop(string current, int slot) {
        if (slot < 1 || slot > 8 || GetForegroundWindow() != GetAncestor(Handle(current), 2))
            throw new Exception("Desktop isn't foreground for the requested shortcut");
        ushort key = (ushort)('0'+slot);
        Send(Key(0x11,false),Key(key,false),Key(key,true),Key(0x11,true));
    }

    private static string Value(AutomationElement editor) {
        object pattern;
        if (editor.TryGetCurrentPattern(ValuePattern.Pattern,out pattern)) {
            var value = ((ValuePattern)pattern).Current;
            return value.IsReadOnly ? null : value.Value;
        }
        if (editor.TryGetCurrentPattern(TextPattern.Pattern,out pattern))
            return ((TextPattern)pattern).DocumentRange.GetText(1024).TrimEnd('\r','\n');
        return null;
    }
    private static bool Focused(AutomationElement editor, IntPtr hwnd) {
        try {
            var focus = AutomationElement.FocusedElement;
            if (GetForegroundWindow() != GetAncestor(hwnd, 2)) return false;
            var id = editor.GetRuntimeId();
            for (int i=0; i<8 && focus != null; i++, focus=TreeWalker.RawViewWalker.GetParent(focus)) {
                if (id.SequenceEqual(focus.GetRuntimeId())) return true;
            }
            return false;
        } catch (ElementNotAvailableException) { return false; }
    }
    private static bool Clear(AutomationElement editor, IntPtr hwnd, string baseline) {
        if (!Focused(editor,hwnd)) return false;
        var value = Value(editor);
        if (value == null || !value.StartsWith(baseline,StringComparison.Ordinal)) return false;
        var inserted = value.Substring(baseline.Length);
        if (inserted != "7" && inserted != "\uFF17" && inserted.TrimEnd() != "\u4E2D\u6587" &&
            !"zhongwen ".StartsWith(inserted,StringComparison.OrdinalIgnoreCase)) return false;
        for (int i=0; i<inserted.Length; i++) Press(0x08);
        Thread.Sleep(100);
        return Value(editor) == baseline;
    }
    public static Result Probe(string id) {
        UsePhysicalCoordinates();
        var result = new Result { LayoutRestored = true };
        var hwnd = Handle(id);
        var root = AutomationElement.FromHandle(hwnd);
        var condition = new AndCondition(
            new OrCondition(
                new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Edit),
                new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Document)
            ),
            new PropertyCondition(AutomationElement.IsEnabledProperty, true),
            new PropertyCondition(AutomationElement.IsKeyboardFocusableProperty, true),
            new PropertyCondition(AutomationElement.IsOffscreenProperty,false),
            new PropertyCondition(AutomationElement.IsPasswordProperty,false)
        );
        if (root == null) { result.Reason = "No accessibility root"; return result; }
        AutomationElement editor = null;
        string baseline = null;
        Point cursor;
        bool haveCursor = GetCursorPos(out cursor);
        var thread = GetWindowThreadProcessId(hwnd,IntPtr.Zero);
        IntPtr original = GetKeyboardLayout(thread);
        bool changed = false, toggled = false;
        try {
            var editors = new List<AutomationElement>();
            foreach (AutomationElement candidate in root.FindAll(TreeScope.Descendants,condition)) editors.Add(candidate);
            if (editors.Count == 0) {
                EnumChildWindows(hwnd,(child,param) => {
                    try {
                        var element = AutomationElement.FromHandle(child);
                        if (element != null)
                            foreach (AutomationElement candidate in element.FindAll(TreeScope.Subtree,condition)) editors.Add(candidate);
                    } catch (ElementNotAvailableException) {}
                    return editors.Count == 0;
                },IntPtr.Zero);
            }
            foreach (AutomationElement candidate in editors) {
                result.Editors++;
                var value = Value(candidate);
                if (value != "") continue;
                result.EmptyEditors++;
                var rect = candidate.Current.BoundingRectangle;
                if (rect.IsEmpty || rect.Width < 12 || rect.Height < 10) continue;
                var point = new Point { X=(int)(rect.X+Math.Min(rect.Width/2,20)), Y=(int)(rect.Y+rect.Height/2) };
                var hit = WindowFromPoint(point);
                if (hit != hwnd && !IsChild(hwnd,hit)) continue;
                result.HitEditors++;
                if (!SetCursorPos(point.X,point.Y)) continue;
                Send(new Input { Data=new InputData { Mouse=new MouseData { Flags=2 } } },
                    new Input { Data=new InputData { Mouse=new MouseData { Flags=4 } } });
                Thread.Sleep(160);
                if (Focused(candidate,hwnd) && Value(candidate) == value) {
                    editor = candidate;
                    baseline = value;
                    break;
                }
            }
            if (editor == null) { result.Reason = "No accessible edit control accepted a safe native click"; return result; }
            result.Clicked = true;
            EndOfEditor();
            if (!Focused(editor,hwnd)) { result.Reason = "The editor lost focus before native input"; return result; }
            Press((ushort)'7');
            Thread.Sleep(150);
            var numeric = Value(editor);
            result.Keyboard = (numeric == baseline+"7" || numeric == baseline+"\uFF17") && Focused(editor,hwnd);
            if (!result.Keyboard || !Clear(editor,hwnd,baseline)) {
                result.Reason = "The edit control did not accept the native key";
                return result;
            }
            if (!IsChinese(original)) {
                var layouts = new IntPtr[GetKeyboardLayoutList(0,null)];
                GetKeyboardLayoutList(layouts.Length,layouts);
                var chinese = layouts.FirstOrDefault(IsChinese);
                if (chinese == IntPtr.Zero || !PostMessage(hwnd,0x50,IntPtr.Zero,chinese)) {
                    result.Reason = "The Chinese input language is unavailable"; return result;
                }
                changed = true;
                Thread.Sleep(250);
                if (!IsChinese(GetKeyboardLayout(thread))) {
                    result.Reason = "The editor thread did not switch input languages"; return result;
                }
            }
            for (int attempt=0; attempt<2; attempt++) {
                foreach (char ch in "ZHONGWEN") {
                    if (!Focused(editor,hwnd)) throw new Exception("The editor lost focus during composition");
                    Press(ch);
                    Thread.Sleep(40);
                }
                if (!Focused(editor,hwnd)) throw new Exception("The editor lost focus before candidate confirmation");
                Press(0x20);
                Thread.Sleep(250);
                var typed = Value(editor);
                if (typed != null && typed.TrimEnd() == baseline+"\u4E2D\u6587" && Focused(editor,hwnd)) {
                    result.Ime = true;
                    return result;
                }
                if (attempt == 0 && typed == baseline+"zhongwen " && Clear(editor,hwnd,baseline)) {
                    Press(0x10);
                    toggled = true;
                    Thread.Sleep(150);
                } else break;
            }
            result.Reason = "The Chinese input method did not commit the expected candidate";
            return result;
        } finally {
            if (editor != null && Focused(editor,hwnd)) {
                if (!result.Ime && Value(editor) == baseline) Press(0x1b);
                result.EditorRestored = Clear(editor,hwnd,baseline);
                if (toggled && result.EditorRestored && Focused(editor,hwnd)) Press(0x10);
            }
            if (changed) {
                PostMessage(hwnd,0x50,IntPtr.Zero,original);
                Thread.Sleep(150);
                result.LayoutRestored = GetKeyboardLayout(thread) == original;
            }
            if (haveCursor) SetCursorPos(cursor.X,cursor.Y);
        }
    }
    public static int Main(string[] args) {
        try {
            if (args[0] == "input") {
                Console.WriteLine(new System.Web.Script.Serialization.JavaScriptSerializer().Serialize(Probe(args[1])));
            } else if (args[0] == "keys") {
                SwitchDesktop(args[1],Int32.Parse(args[2]));
            } else if (args[0] == "screenshot") {
                UsePhysicalCoordinates();
                using (var bitmap = new System.Drawing.Bitmap(Int32.Parse(args[4]), Int32.Parse(args[5]))) {
                    using (var graphics = System.Drawing.Graphics.FromImage(bitmap)) {
                        graphics.CopyFromScreen(Int32.Parse(args[2]), Int32.Parse(args[3]), 0, 0, bitmap.Size);
                    }
                    bitmap.Save(args[1], System.Drawing.Imaging.ImageFormat.Png);
                }
            } else {
                throw new ArgumentException("Choose input, keys or screenshot");
            }
            return 0;
        } catch (Exception error) {
            Console.Error.WriteLine(error.Message);
            return 1;
        }
    }
}
