CC ?= cc
CFLAGS = -std=c11 -O2 -Wall -Wextra -Iinclude -Isrc
LDFLAGS = -lpthread -lm

BUILD = build
CORE_SRCS = src/dvcr_json.c src/dvcr_crypto.c src/dvcr_core.c
CORE_OBJS = $(BUILD)/dvcr_json.o $(BUILD)/dvcr_crypto.o $(BUILD)/dvcr_core.o

.PHONY: all clean test

all: $(BUILD)/libdvcr.a $(BUILD)/libdvcr.dylib $(BUILD)/dvcr-c

$(BUILD):
	mkdir -p $(BUILD)

$(BUILD)/%.o: src/%.c | $(BUILD)
	$(CC) $(CFLAGS) -fPIC -c $< -o $@

$(BUILD)/libdvcr.a: $(CORE_OBJS)
	ar rcs $@ $^

$(BUILD)/libdvcr.dylib: $(CORE_OBJS)
	$(CC) -shared -o $@ $^ -lm

$(BUILD)/dvcr-c: $(BUILD)/dvcr_server.o $(BUILD)/libdvcr.a
	$(CC) -o $@ $(BUILD)/dvcr_server.o $(BUILD)/libdvcr.a $(LDFLAGS)

test: $(BUILD)/dvcr-c
	./$(BUILD)/dvcr-c --test-vectors ../../conformance/vectors

clean:
	rm -rf $(BUILD)
