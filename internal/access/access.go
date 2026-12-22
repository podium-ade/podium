// Package access is what a person may see and change in Podium: a fixed catalog of areas,
// each at none, view or edit.
//
// It is shared by podium-server, which decides a caller's permissions and gates its own API
// with them, and the conductor, which reads them from the header the server's proxy sets.
// Neither side may invent an area the other does not know, which is why the catalog lives
// here and not in either one.
//
// A role is a set of permissions. Owner and admin are built in and hold every area at its
// top level. Member is built in too, but its permissions are the organization's to set: it
// is what everybody signed in gets. A custom role adds to that. A person's permissions are
// the highest level any of their roles gives each area, so a role can only ever add.
package access

import (
	"fmt"
	"slices"
	"sort"
	"strings"
)

// Level is how much of an area somebody may use. The order matters: a higher level
// includes every lower one.
type Level int8

// The levels, lowest first.
const (
	None Level = iota
	View
	Edit
)

// String is the level as the API and the header spell it.
func (l Level) String() string {
	switch l {
	case View:
		return "view"
	case Edit:
		return "edit"
	default:
		return "none"
	}
}

// ParseLevel reads a level as String writes it. Empty is None.
func ParseLevel(s string) (Level, bool) {
	switch strings.ToLower(strings.TrimSpace(s)) {
	case "", "none":
		return None, true
	case "view":
		return View, true
	case "edit":
		return Edit, true
	default:
		return None, false
	}
}

// Area is one part of Podium a permission is about.
type Area string

// The areas, grouped as the navigation groups them: work, agents, access, compute and the
// organization.
const (
	Chat         Area = "chat"
	Tasks        Area = "tasks"
	Routines     Area = "routines"
	Issues       Area = "issues"
	Assistants   Area = "assistants"
	Playbooks    Area = "playbooks"
	Skills       Area = "skills"
	Memory       Area = "memory"
	MCP          Area = "mcp"
	Channels     Area = "channels"
	Secrets      Area = "secrets"
	Models       Area = "models"
	Compute      Area = "compute"
	Usage        Area = "usage"
	Members      Area = "members"
	Connections  Area = "connections"
	Organization Area = "organization"
)

// Spec is one area of the catalog and the levels a role may give it, besides None. An area
// with nothing to change offers View alone; one whose reading is everybody's offers Edit
// alone.
type Spec struct {
	Area   Area
	Levels []Level
}

// Catalog is every area, in the order the Roles screen lists them.
//
// Members offers View alone: changing people and roles is the owner's, and no role can
// grant it. Organization offers Edit alone: everybody signed in reads the organization's
// name, so there is nothing for View to add. Connections offers Edit alone too: its screens
// are for changing GitHub, Slack and Linear and who turns act as, and reading the
// connections shows credential hints, which are for whoever may change them.
var Catalog = []Spec{
	{Chat, []Level{View, Edit}},
	{Tasks, []Level{View, Edit}},
	{Routines, []Level{View, Edit}},
	{Issues, []Level{View}},
	{Assistants, []Level{View, Edit}},
	{Playbooks, []Level{View, Edit}},
	{Skills, []Level{View, Edit}},
	{Memory, []Level{View, Edit}},
	{MCP, []Level{View, Edit}},
	{Channels, []Level{View, Edit}},
	{Secrets, []Level{View, Edit}},
	{Models, []Level{View, Edit}},
	{Compute, []Level{View, Edit}},
	{Usage, []Level{View}},
	{Members, []Level{View}},
	{Connections, []Level{Edit}},
	{Organization, []Level{Edit}},
}

// SpecOf is the catalog entry for an area, or false when the area is not in it.
func SpecOf(a Area) (Spec, bool) {
	for _, s := range Catalog {
		if s.Area == a {
			return s, true
		}
	}
	return Spec{}, false
}

// Top is the highest level an area can be given.
func (s Spec) Top() Level {
	top := None
	for _, l := range s.Levels {
		top = max(top, l)
	}
	return top
}

// Permissions is a level for each area. An area that is missing is None.
type Permissions map[Area]Level

// Allows reports whether the permissions give area at least need. None is always allowed.
func (p Permissions) Allows(a Area, need Level) bool {
	if need == None {
		return true
	}
	return p[a] >= need
}

// Add raises each area to the higher of the two. It is how a person's roles combine.
func (p Permissions) Add(o Permissions) {
	for a, l := range o {
		if l > p[a] {
			p[a] = l
		}
	}
}

// Clone is a copy that can be changed without changing p.
func (p Permissions) Clone() Permissions {
	out := make(Permissions, len(p))
	for a, l := range p {
		out[a] = l
	}
	return out
}

// Full is every area at its top level: what an owner and an admin hold.
func Full() Permissions {
	out := make(Permissions, len(Catalog))
	for _, s := range Catalog {
		out[s.Area] = s.Top()
	}
	return out
}

// DefaultMember is what everybody signed in could do before roles were customisable, and
// what Member holds until the organization changes it. Writing a personal thing — one's own
// secret, model key, MCP server, personality or GitHub account — is nobody's permission to
// give or take: it is always the person's.
func DefaultMember() Permissions {
	return Permissions{
		Chat:       Edit,
		Tasks:      Edit,
		Routines:   Edit,
		Issues:     View,
		Assistants: View,
		Playbooks:  View,
		Skills:     View,
		Memory:     View,
		MCP:        View,
		Channels:   View,
		Secrets:    View,
		Models:     View,
		Compute:    View,
		Usage:      View,
		Members:    View,
		// Connections and Organization are left out: None.
	}
}

// FromStrings reads permissions as the API carries them, area to level name. An area the
// catalog lacks, a level that is not a level, or a level the area does not offer is an
// error, so a typo never saves as a silent None. Areas left out are None.
func FromStrings(in map[string]string) (Permissions, error) {
	out := Permissions{}
	for name, levelName := range in {
		a := Area(strings.ToLower(strings.TrimSpace(name)))
		spec, ok := SpecOf(a)
		if !ok {
			return nil, fmt.Errorf("%q is not a permission area", name)
		}
		l, ok := ParseLevel(levelName)
		if !ok {
			return nil, fmt.Errorf("%q is not a level: use none, view or edit", levelName)
		}
		if l != None && !slices.Contains(spec.Levels, l) {
			return nil, fmt.Errorf("%s cannot be given %s", a, l)
		}
		if l != None {
			out[a] = l
		}
	}
	return out, nil
}

// Strings is FromStrings' inverse, with every catalog area present so a reader never has
// to guess what a missing key means.
func (p Permissions) Strings() map[string]string {
	out := make(map[string]string, len(Catalog))
	for _, s := range Catalog {
		out[string(s.Area)] = p[s.Area].String()
	}
	return out
}

// Header is the permissions as podium-server's proxy sends them to the conductor:
// "area:level" pairs joined by commas, None left out, sorted so equal sets are equal
// strings.
func (p Permissions) Header() string {
	parts := make([]string, 0, len(p))
	for a, l := range p {
		if l == None {
			continue
		}
		parts = append(parts, string(a)+":"+l.String())
	}
	sort.Strings(parts)
	return strings.Join(parts, ",")
}

// ParseHeader reads Header. Anything it does not understand is dropped rather than
// failing the request: a conductor older or newer than the server should refuse what it
// cannot read, not everything.
func ParseHeader(h string) Permissions {
	out := Permissions{}
	for _, part := range strings.Split(h, ",") {
		name, levelName, ok := strings.Cut(strings.TrimSpace(part), ":")
		if !ok {
			continue
		}
		a := Area(name)
		if _, known := SpecOf(a); !known {
			continue
		}
		if l, ok := ParseLevel(levelName); ok && l > out[a] {
			out[a] = l
		}
	}
	return out
}
