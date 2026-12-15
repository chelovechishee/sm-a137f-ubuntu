-- The ringtone's own output, a13-ring (/usr/share/wireplumber/wireplumber.conf.d/
-- a13-sound.conf):
-- - the streams that a13.ring.rules match (the incoming call's ringtone)
--   are linked to it, whatever the default output is (without a13-ring
--   they go to the default output as before).
lutils = require ("linking-utils")
log = Log.open_topic ("s-a13-ring")

local SINK = "a13-ring"
local rules = Conf.get_section_as_json ("a13.ring.rules", Json.Array {})

-- (match_rules_update_properties would count only properties it changes:
-- none, the second time the same stream is linked)
local function isRing (props)
  local ring = false
  JsonUtils.match_rules (rules, props, function (action)
    if action == "update-props" then
      ring = true
    end
    return true
  end)
  return ring
end

SimpleEventHook {
  name = "linking/a13-ring-target",
  before = "linking/find-defined-target",
  interests = {
    EventInterest {
      Constraint { "event.type", "=", "select-target" },
    },
  },
  execute = function (event)
    local _, om, si, si_props, si_flags, target = lutils:unwrap_select_target_event (event)
    if target or not isRing (si_props) then
      return
    end
    local sink = om:lookup {
      type = "SiLinkable",
      Constraint { "node.name", "=", SINK },
    }
    if sink and lutils.canLink (si_props, sink) then
      log:notice (si, "ringtone " .. tostring (si_props ["node.name"]) .. " -> " .. SINK)
      -- (as a target the stream names itself: WirePlumber's later hooks then
      -- keep it, instead of putting the default output's filter in its place)
      si_flags.has_defined_target = true
      si_flags.has_node_defined_target = true
      event:set_data ("target", sink)
    else
      log:warning (si, SINK .. " missing: the ringtone goes to the default output")
    end
  end
}:register ()
