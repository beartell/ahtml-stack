using System.Text;

namespace Dvcr.Core;

public record SlotDelta(string Template, string Slot, string Chunk);

public sealed class IncrementalSlotParser
{
    private readonly HashSet<string> _allowedTemplates;
    private readonly HashSet<string> _allowedSlots;
    private readonly Action<SlotDelta>? _onDelta;

    private string _template = "";
    private readonly List<SlotDelta> _pending = [];
    private int _depth;
    private bool _inString;
    private bool _escape;
    private bool _unicodeMode;
    private readonly StringBuilder _unicodeBuf = new();
    private readonly StringBuilder _curStr = new();
    private bool _expectKey;
    private bool _expectColon;
    private bool _expectValue;
    private string _topKey = "";
    private bool _inSlotsObj;
    private int _slotsDepth;
    private string _curSlotKey = "";
    private bool _capturingSlotVal;
    private bool _capturingTplVal;
    private bool _expectSlotColon;
    private bool _expectSlotVal;

    public IncrementalSlotParser(IEnumerable<string> allowedTemplates, IEnumerable<string> allowedSlots, Action<SlotDelta>? onDelta)
    {
        _allowedTemplates = new HashSet<string>(allowedTemplates);
        _allowedSlots = new HashSet<string>(allowedSlots);
        _onDelta = onDelta;
    }

    public void Feed(string chunk)
    {
        foreach (char c in chunk)
        {
            if (_inString)
            {
                if (_unicodeMode)
                {
                    _unicodeBuf.Append(c);
                    if (_unicodeBuf.Length == 4)
                    {
                        char decoded = (char)Convert.ToUInt16(_unicodeBuf.ToString(), 16);
                        _unicodeBuf.Clear();
                        _unicodeMode = false;
                        AppendDecoded(decoded.ToString());
                    }
                    continue;
                }
                if (_escape)
                {
                    _escape = false;
                    switch (c)
                    {
                        case '"': case '\\': case '/': AppendDecoded(c.ToString()); break;
                        case 'b': AppendDecoded("\b"); break;
                        case 'f': AppendDecoded("\f"); break;
                        case 'n': AppendDecoded("\n"); break;
                        case 'r': AppendDecoded("\r"); break;
                        case 't': AppendDecoded("\t"); break;
                        case 'u': _unicodeMode = true; _unicodeBuf.Clear(); break;
                        default: AppendDecoded(c.ToString()); break;
                    }
                    continue;
                }
                if (c == '\\') { _escape = true; continue; }
                if (c == '"') { _inString = false; OnStringEnd(); continue; }
                AppendDecoded(c.ToString());
                continue;
            }

            switch (c)
            {
                case ' ': case '\t': case '\r': case '\n': break;
                case '{':
                    _depth++;
                    if (_depth == 1) _expectKey = true;
                    else if (_depth == 2 && _expectValue && _topKey == "slots")
                    {
                        _inSlotsObj = true;
                        _slotsDepth = _depth;
                        _expectValue = false;
                        _expectKey = true;
                    }
                    break;
                case '}':
                    if (_inSlotsObj && _depth == _slotsDepth)
                    {
                        _inSlotsObj = false;
                        _curSlotKey = "";
                        _expectSlotColon = false;
                        _expectSlotVal = false;
                    }
                    _depth--;
                    if (_depth == 1) { _expectKey = false; _expectValue = false; _topKey = ""; }
                    break;
                case ':':
                    if (_inSlotsObj && _depth == _slotsDepth && _expectSlotColon)
                    {
                        _expectSlotColon = false;
                        _expectSlotVal = true;
                    }
                    else if (_depth == 1 && _expectColon)
                    {
                        _expectColon = false;
                        _expectValue = true;
                    }
                    break;
                case ',':
                    if (_inSlotsObj && _depth == _slotsDepth)
                    {
                        _curSlotKey = "";
                        _expectSlotVal = false;
                        _expectKey = true;
                    }
                    else if (_depth == 1)
                    {
                        _topKey = "";
                        _expectValue = false;
                        _expectKey = true;
                    }
                    break;
                case '"':
                    _inString = true;
                    _curStr.Clear();
                    _capturingTplVal = false;
                    _capturingSlotVal = false;
                    if (_inSlotsObj && _depth == _slotsDepth && _expectSlotVal)
                    {
                        _expectSlotVal = false;
                        if (_allowedSlots.Count == 0 || _allowedSlots.Contains(_curSlotKey))
                            _capturingSlotVal = true;
                    }
                    else if (_depth == 1 && _expectValue)
                    {
                        _expectValue = false;
                        if (_topKey == "template") _capturingTplVal = true;
                    }
                    break;
            }
        }
    }

    private void AppendDecoded(string s)
    {
        if (_capturingSlotVal)
        {
            if (string.IsNullOrEmpty(_template)) _pending.Add(new SlotDelta("", _curSlotKey, s));
            else _onDelta?.Invoke(new SlotDelta(_template, _curSlotKey, s));
        }
        else _curStr.Append(s);
    }

    private void OnStringEnd()
    {
        if (_capturingSlotVal) { _capturingSlotVal = false; return; }
        string val = _curStr.ToString();
        _curStr.Clear();
        if (_capturingTplVal)
        {
            _capturingTplVal = false;
            if (_allowedTemplates.Count > 0 && !_allowedTemplates.Contains(val))
                throw new InvalidOperationException($"unauthorized template: {val}");
            _template = val;
            foreach (var d in _pending) _onDelta?.Invoke(new SlotDelta(_template, d.Slot, d.Chunk));
            _pending.Clear();
            return;
        }
        if (_inSlotsObj && _depth == _slotsDepth && _expectKey)
        {
            _expectKey = false;
            _curSlotKey = val;
            _expectSlotColon = true;
            return;
        }
        if (_depth == 1 && _expectKey)
        {
            _expectKey = false;
            _topKey = val;
            _expectColon = true;
        }
    }
}
