package main

import (
	"os"
	"path/filepath"
	"testing"
)

// Exact file bytes from the 0.7.18 Windows release, treated as inert data.
const retiredSource = `export function parseUpdateCode(code,current){
  const match=typeof code==='string'&&code.trim().match(/^LINK-UPDATE (\d{1,4}\.\d{1,4}\.\d{1,4}) ([a-f\d]{64})$/i);
  if(!match)return {error:'Вставьте код обновления из публикации CRAFTCODE.'};
  if(typeof current!=='string')return {error:'Вставьте код обновления из публикации CRAFTCODE.'};
  const version=match[1],a=version.split('.').map(Number),b=current.split('.').map(Number);
  const diff=a.map((n,i)=>n-b[i]).find(n=>n!==0);
  if(!(diff>0)||a.join('.')!==version)return {error:'Эта версия уже установлена или устарела.'};
  return {version,sha:match[2].toLowerCase(),name:'CRAFTCODE-LINK-'+version+'-Setup-x64.exe'};
}
`

func TestLegacyModuleRemoval(t *testing.T) {
	for _, mode := range []string{"original", "edited", "unknown", "hardlink", "directory"} {
		t.Run(mode, func(t *testing.T) {
			p := filepath.Join(t.TempDir(), "LINK")
			file(t, filepath.Join(p, "CRAFTCODE-LINK.exe"))
			module := filepath.Join(p, filepath.FromSlash(legacyModule))
			other := filepath.Join(filepath.Dir(module), "unmanaged.mjs")
			file(t, other)
			content := retiredSource
			switch mode {
			case "edited":
				content = "!" + content[1:]
			case "unknown":
				content = "personal notes"
			}
			if mode == "directory" {
				file(t, filepath.Join(module, "save"))
			} else if err := os.WriteFile(module, []byte(content), 0600); err != nil {
				t.Fatal(err)
			}
			if mode == "hardlink" {
				if err := os.Link(module, filepath.Join(p, "reference")); err != nil {
					t.Fatal(err)
				}
			}
			if err := removePayload(p); err != nil {
				t.Fatal(err)
			}
			exists(t, filepath.Join(p, "CRAFTCODE-LINK.exe"), false)
			exists(t, other, true)
			switch mode {
			case "original":
				exists(t, module, false)
			case "directory":
				exists(t, filepath.Join(module, "save"), true)
			default:
				if got, err := os.ReadFile(module); err != nil || string(got) != content {
					t.Fatalf("changed unowned file: %v", err)
				}
			}
		})
	}
}
