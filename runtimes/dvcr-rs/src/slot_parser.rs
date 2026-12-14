use std::collections::HashSet;

#[derive(Debug, Clone)]
pub struct SlotDelta {
    pub template: String,
    pub slot: String,
    pub chunk: String,
}

pub struct IncrementalSlotParser {
    allowed_templates: HashSet<String>,
    allowed_slots: HashSet<String>,
    template: String,
    pending: Vec<SlotDelta>,
    depth: usize,
    in_string: bool,
    escape: bool,
    unicode_mode: bool,
    unicode_buf: String,
    pending_high_surr: Option<u16>,
    cur_str: String,
    expect_key: bool,
    expect_colon: bool,
    expect_value: bool,
    top_key: String,
    in_slots_obj: bool,
    slots_depth: usize,
    cur_slot_key: String,
    capturing_slot_val: bool,
    capturing_tpl_val: bool,
    expect_slot_colon: bool,
    expect_slot_val: bool,
}

impl IncrementalSlotParser {
    pub fn new(allowed_templates: &[String], allowed_slots: &[String]) -> Self {
        Self {
            allowed_templates: allowed_templates.iter().cloned().collect(),
            allowed_slots: allowed_slots.iter().cloned().collect(),
            template: String::new(),
            pending: Vec::new(),
            depth: 0,
            in_string: false,
            escape: false,
            unicode_mode: false,
            unicode_buf: String::new(),
            pending_high_surr: None,
            cur_str: String::new(),
            expect_key: false,
            expect_colon: false,
            expect_value: false,
            top_key: String::new(),
            in_slots_obj: false,
            slots_depth: 0,
            cur_slot_key: String::new(),
            capturing_slot_val: false,
            capturing_tpl_val: false,
            expect_slot_colon: false,
            expect_slot_val: false,
        }
    }

    pub fn feed<F>(&mut self, chunk: &str, mut on_delta: F) -> Result<(), String>
    where
        F: FnMut(SlotDelta),
    {
        for c in chunk.chars() {
            if self.in_string {
                if self.unicode_mode {
                    self.unicode_buf.push(c);
                    if self.unicode_buf.len() == 4 {
                        let code = u16::from_str_radix(&self.unicode_buf, 16)
                            .map_err(|_| format!("bad unicode escape \\u{}", self.unicode_buf))?;
                        self.unicode_buf.clear();
                        self.unicode_mode = false;
                        if let Some(hi) = self.pending_high_surr.take() {
                            let cp = 0x10000 + (((hi as u32 - 0xD800) << 10) | (code as u32 - 0xDC00));
                            if let Some(ch) = char::from_u32(cp) {
                                self.append_decoded(&ch.to_string(), &mut on_delta);
                            }
                        } else if (0xD800..=0xDBFF).contains(&code) {
                            self.pending_high_surr = Some(code);
                        } else if let Some(ch) = char::from_u32(code as u32) {
                            self.append_decoded(&ch.to_string(), &mut on_delta);
                        }
                    }
                    continue;
                }
                if self.escape {
                    self.escape = false;
                    match c {
                        '"' | '\\' | '/' => self.append_decoded(&c.to_string(), &mut on_delta),
                        'b' => self.append_decoded("\x08", &mut on_delta),
                        'f' => self.append_decoded("\x0c", &mut on_delta),
                        'n' => self.append_decoded("\n", &mut on_delta),
                        'r' => self.append_decoded("\r", &mut on_delta),
                        't' => self.append_decoded("\t", &mut on_delta),
                        'u' => {
                            self.unicode_mode = true;
                            self.unicode_buf.clear();
                        }
                        other => self.append_decoded(&other.to_string(), &mut on_delta),
                    }
                    continue;
                }
                if c == '\\' {
                    self.escape = true;
                    continue;
                }
                if c == '"' {
                    self.in_string = false;
                    self.on_string_end(&mut on_delta)?;
                    continue;
                }
                self.append_decoded(&c.to_string(), &mut on_delta);
                continue;
            }

            match c {
                ' ' | '\t' | '\r' | '\n' => {}
                '{' => {
                    self.depth += 1;
                    if self.depth == 1 {
                        self.expect_key = true;
                    } else if self.depth == 2 && self.expect_value && self.top_key == "slots" {
                        self.in_slots_obj = true;
                        self.slots_depth = self.depth;
                        self.expect_value = false;
                        self.expect_key = true;
                    }
                }
                '}' => {
                    if self.in_slots_obj && self.depth == self.slots_depth {
                        self.in_slots_obj = false;
                        self.cur_slot_key.clear();
                        self.expect_slot_colon = false;
                        self.expect_slot_val = false;
                    }
                    self.depth = self.depth.saturating_sub(1);
                    if self.depth == 1 {
                        self.expect_key = false;
                        self.expect_value = false;
                        self.top_key.clear();
                    }
                }
                ':' => {
                    if self.in_slots_obj && self.depth == self.slots_depth && self.expect_slot_colon {
                        self.expect_slot_colon = false;
                        self.expect_slot_val = true;
                    } else if self.depth == 1 && self.expect_colon {
                        self.expect_colon = false;
                        self.expect_value = true;
                    }
                }
                ',' => {
                    if self.in_slots_obj && self.depth == self.slots_depth {
                        self.cur_slot_key.clear();
                        self.expect_slot_val = false;
                        self.expect_key = true;
                    } else if self.depth == 1 {
                        self.top_key.clear();
                        self.expect_value = false;
                        self.expect_key = true;
                    }
                }
                '"' => {
                    self.in_string = true;
                    self.cur_str.clear();
                    self.capturing_tpl_val = false;
                    self.capturing_slot_val = false;
                    if self.in_slots_obj && self.depth == self.slots_depth && self.expect_slot_val {
                        self.expect_slot_val = false;
                        if self.allowed_slots.is_empty() || self.allowed_slots.contains(&self.cur_slot_key) {
                            self.capturing_slot_val = true;
                        }
                    } else if self.depth == 1 && self.expect_value {
                        self.expect_value = false;
                        if self.top_key == "template" {
                            self.capturing_tpl_val = true;
                        }
                    }
                }
                _ => {}
            }
        }
        Ok(())
    }

    fn append_decoded<F: FnMut(SlotDelta)>(&mut self, s: &str, on_delta: &mut F) {
        if self.capturing_slot_val {
            if self.template.is_empty() {
                self.pending.push(SlotDelta {
                    template: String::new(),
                    slot: self.cur_slot_key.clone(),
                    chunk: s.to_string(),
                });
            } else {
                on_delta(SlotDelta {
                    template: self.template.clone(),
                    slot: self.cur_slot_key.clone(),
                    chunk: s.to_string(),
                });
            }
        } else {
            self.cur_str.push_str(s);
        }
    }

    fn on_string_end<F: FnMut(SlotDelta)>(&mut self, on_delta: &mut F) -> Result<(), String> {
        if self.capturing_slot_val {
            self.capturing_slot_val = false;
            return Ok(());
        }
        let val = std::mem::take(&mut self.cur_str);
        if self.capturing_tpl_val {
            self.capturing_tpl_val = false;
            if !self.allowed_templates.is_empty() && !self.allowed_templates.contains(&val) {
                return Err(format!("unauthorized template: {}", val));
            }
            self.template = val;
            for d in self.pending.drain(..) {
                on_delta(SlotDelta {
                    template: self.template.clone(),
                    slot: d.slot,
                    chunk: d.chunk,
                });
            }
            return Ok(());
        }
        if self.in_slots_obj && self.depth == self.slots_depth && self.expect_key {
            self.expect_key = false;
            self.cur_slot_key = val;
            self.expect_slot_colon = true;
            return Ok(());
        }
        if self.depth == 1 && self.expect_key {
            self.expect_key = false;
            self.top_key = val;
            self.expect_colon = true;
        }
        Ok(())
    }
}
