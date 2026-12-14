CXX ?= c++
CXXFLAGS = -std=c++20 -O2 -Wall -Wextra -Iinclude -I../dvcr-c/include -I../dvcr-c/src
LDFLAGS = -lpthread -lm
LIBDVCR = ../dvcr-c/build/libdvcr.a
BUILD = build

.PHONY: all clean test

all: $(BUILD)/dvcr-cpp

$(LIBDVCR):
	$(MAKE) -C ../dvcr-c build/libdvcr.a

$(BUILD):
	mkdir -p $(BUILD)

$(BUILD)/dvcr-cpp: src/main.cpp include/dvcr.hpp $(LIBDVCR) | $(BUILD)
	$(CXX) $(CXXFLAGS) src/main.cpp $(LIBDVCR) -o $@ $(LDFLAGS)

test: $(BUILD)/dvcr-cpp
	./$(BUILD)/dvcr-cpp --test-vectors ../../conformance/vectors

clean:
	rm -rf $(BUILD)
