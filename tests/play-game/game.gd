extends Node2D

# This fixture publishes only its own window id and on-board state.
var lane := 1
var right := false
var records: FileAccess
var ticks := 0.0
var folder := OS.get_environment("LINK_TEST_BOARD")

func _ready():
    if folder.is_empty() or not folder.get_file().begins_with("link-five-lanes-"):
        get_tree().quit(2)
        return
    records = FileAccess.open(folder.path_join("board.txt"), FileAccess.WRITE)
    records.store_line("window " + str(DisplayServer.window_get_native_handle(DisplayServer.WINDOW_HANDLE)))
    records.flush()
    DisplayServer.window_set_title("LINK | Five lanes | QA")

func _input(event):
    if event is InputEventKey and event.keycode == KEY_RIGHT and not event.echo:
        right = event.pressed
        if right:
            lane = (lane + 1) % 5
        records.store_line("state %d %d 0" % [lane, 2 if right else 0])
        records.flush()
        queue_redraw()

func _process(delta):
    ticks += delta
    if ticks > 60.0 or FileAccess.file_exists(folder.path_join("close")):
        get_tree().quit()

func _draw():
    draw_rect(Rect2(0, 0, 480, 264), Color("111824"))
    for i in 5:
        var tile := Color("1f2c39")
        if lane == i:
            tile = Color("ffaf5c") if right else Color("62d8c9")
        draw_rect(Rect2(12 + i * 92, 64, 84, 128), tile)
